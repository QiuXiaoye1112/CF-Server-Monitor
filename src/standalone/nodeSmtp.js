import net from 'node:net';
import tls from 'node:tls';

const DEFAULT_SMTP_TIMEOUT_MS = 15000;

function encodeMimeHeader(value) {
  const str = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!str) return '';
  if (/^[\x20-\x7E]+$/.test(str)) return str;
  return `=?UTF-8?B?${Buffer.from(str, 'utf8').toString('base64')}?=`;
}

function dotStuffBody(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, '\r\n')
    .replace(/(^|\r\n)\./g, '$1..');
}

function createSmtpReader(socket, timeoutMs = DEFAULT_SMTP_TIMEOUT_MS) {
  let buffer = '';
  let closed = false;
  let pending = null;

  const failPending = err => {
    if (pending) {
      const { reject, timer } = pending;
      clearTimeout(timer);
      pending = null;
      reject(err);
    }
  };

  const tryResolve = () => {
    if (!pending) return;
    const lines = buffer.split('\r\n');
    if (lines.length < 2) return;

    const completeLines = lines.slice(0, -1);
    const collected = [];
    for (let i = 0; i < completeLines.length; i++) {
      const line = completeLines[i];
      collected.push(line);
      if (/^\d{3} /.test(line)) {
        const consumed = collected.join('\r\n').length + 2;
        buffer = buffer.slice(consumed);
        const code = Number(line.slice(0, 3));
        const { resolve, timer } = pending;
        clearTimeout(timer);
        pending = null;
        resolve({ code, text: collected.join('\n') });
        return;
      }
    }
  };

  const onData = chunk => {
    buffer += chunk.toString('utf8');
    tryResolve();
  };
  const onError = err => {
    closed = true;
    failPending(err);
  };
  const onClose = () => {
    closed = true;
    failPending(new Error('SMTP connection closed'));
  };

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);

  return {
    detach() {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    },
    readResponse(expectedCodes) {
      if (closed) {
        return Promise.reject(new Error('SMTP connection closed'));
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = null;
          reject(new Error('SMTP timeout'));
        }, timeoutMs);
        pending = {
          timer,
          resolve: res => {
            if (Array.isArray(expectedCodes) && !expectedCodes.includes(res.code)) {
              reject(new Error(`SMTP error ${res.code}: ${res.text}`));
              return;
            }
            resolve(res);
          },
          reject
        };
        tryResolve();
      });
    }
  };
}

function writeLine(socket, line) {
  return new Promise((resolve, reject) => {
    socket.write(`${line}\r\n`, 'utf8', err => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function connectSocket(options, useTls) {
  return new Promise((resolve, reject) => {
    const socket = useTls
      ? tls.connect({
          host: options.host,
          port: options.port,
          servername: options.host
        })
      : net.connect({
          host: options.host,
          port: options.port
        });

    const eventName = useTls ? 'secureConnect' : 'connect';
    const onConnect = () => {
      socket.off('error', onError);
      resolve(socket);
    };
    const onError = err => {
      socket.off(eventName, onConnect);
      reject(err);
    };
    socket.once(eventName, onConnect);
    socket.once('error', onError);
  });
}

function upgradeToTls(plainSocket, host) {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({
      socket: plainSocket,
      servername: host
    });
    const onSecure = () => {
      tlsSocket.off('error', onError);
      resolve(tlsSocket);
    };
    const onError = err => {
      tlsSocket.off('secureConnect', onSecure);
      reject(err);
    };
    tlsSocket.once('secureConnect', onSecure);
    tlsSocket.once('error', onError);
  });
}

export async function sendMail(config, message) {
  const host = String(config?.host || '').trim();
  const port = Number(config?.port || 587);
  const username = String(config?.username || '');
  const password = String(config?.password || '');
  const from = String(config?.from || username).replace(/[\r\n]/g, '').trim();
  const recipients = Array.isArray(config?.to)
    ? config.to.map(v => String(v || '').replace(/[\r\n]/g, '').trim()).filter(Boolean)
    : [String(config?.to || '').replace(/[\r\n]/g, '').trim()].filter(Boolean);
  const secureTransport = String(config?.secureTransport || 'auto').toLowerCase();

  if (!host) throw new Error('Missing SMTP host');
  if (recipients.length === 0) throw new Error('Missing SMTP recipients');

  const implicitTls = secureTransport === 'tls' || (secureTransport === 'auto' && port === 465);
  let socket = await connectSocket({ host, port }, implicitTls);
  let reader = createSmtpReader(socket);

  try {
    await reader.readResponse([220]);
    await writeLine(socket, 'EHLO localhost');
    const ehlo = await reader.readResponse([250]);

    if (!implicitTls && (secureTransport === 'starttls' || (secureTransport === 'auto' && /STARTTLS/i.test(ehlo.text)))) {
      await writeLine(socket, 'STARTTLS');
      await reader.readResponse([220]);
      reader.detach();
      socket = await upgradeToTls(socket, host);
      reader = createSmtpReader(socket);
      await writeLine(socket, 'EHLO localhost');
      await reader.readResponse([250]);
    }

    await writeLine(socket, 'AUTH LOGIN');
    await reader.readResponse([334]);
    await writeLine(socket, Buffer.from(username, 'utf8').toString('base64'));
    await reader.readResponse([334]);
    await writeLine(socket, Buffer.from(password, 'utf8').toString('base64'));
    await reader.readResponse([235]);

    await writeLine(socket, `MAIL FROM:<${from}>`);
    await reader.readResponse([250]);

    for (const rcpt of recipients) {
      await writeLine(socket, `RCPT TO:<${rcpt}>`);
      await reader.readResponse([250, 251]);
    }

    await writeLine(socket, 'DATA');
    await reader.readResponse([354]);

    const mimeLines = [
      `From: <${from}>`,
      `To: ${recipients.map(r => `<${r}>`).join(', ')}`,
      `Subject: ${encodeMimeHeader(message?.subject || 'Notification')}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@${host}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      dotStuffBody(message?.text || ''),
      '.'
    ];
    await writeLine(socket, mimeLines.join('\r\n'));
    await reader.readResponse([250]);

    await writeLine(socket, 'QUIT');
    await reader.readResponse([221]).catch(() => {});
  } finally {
    reader.detach();
    try {
      socket.end();
      socket.destroy();
    } catch (_) {}
  }
}
