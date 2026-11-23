const SPARSE_HISTORY_MIN_HOURS = 1;

export function shouldUseSparseHistorySampling(queryHours) {
  return queryHours > SPARSE_HISTORY_MIN_HOURS;
}

function buildSampleJsonExpression(tableName, jsonColumns, sampleOrder) {
  return `(
    SELECT json_object(${jsonColumns})
    FROM ${tableName}
    WHERE id >= ranges.start_id
      AND id < ranges.end_id
    ORDER BY id ${sampleOrder}
    LIMIT 1
  )`;
}

function buildBucketedLatencyJsonExpression(tableName, columnList, sampleOrder = 'AVG') {
  const normalizedOrder = String(sampleOrder || '').toUpperCase();
  const jsonPairs = [`'timestamp'`, 'MAX(timestamp)'];
  for (const column of columnList) {
    if (column.startsWith('loss_')) {
      jsonPairs.push(
        `'${column}'`,
        `CASE WHEN MAX(CASE WHEN ${column} = 'false' THEN 1 ELSE 0 END) = 1 THEN 'false' ELSE ROUND(AVG(CASE WHEN ${column} IS NOT NULL AND ${column} != 'false' THEN CAST(${column} AS REAL) END), 1) END`
      );
    } else if (column.startsWith('ping_')) {
      if (normalizedOrder === 'DESC') {
        jsonPairs.push(
          `'${column}'`,
          `(SELECT p.${column} FROM ${tableName} AS p WHERE p.id >= ranges.start_id AND p.id < ranges.end_id ORDER BY p.id DESC LIMIT 1)`
        );
      } else {
        jsonPairs.push(
          `'${column}'`,
          `CASE WHEN MAX(CASE WHEN ${column} = 'false' THEN 1 ELSE 0 END) = 1 THEN 'false' ELSE CAST(ROUND(AVG(CASE WHEN typeof(${column}) IN ('integer', 'real') AND ${column} > 0 THEN ${column} END)) AS INTEGER) END`
        );
      }
    } else {
      jsonPairs.push(`'${column}'`, `MAX(${column})`);
    }
  }

  return `(
    SELECT CASE
      WHEN COUNT(*) = 0 THEN NULL
      ELSE json_object(${jsonPairs.join(', ')})
    END
    FROM ${tableName}
    WHERE id >= ranges.start_id
      AND id < ranges.end_id
  )`;
}

export function buildBucketedLatencyQuery({
  columns,
  queryStart,
  queryEnd,
  firstRangeEnd,
  intervalMs,
  idPrefix,
  oldTableExists,
  tableBoundary,
  sampleOrder = 'AVG'
}) {
  const columnList = Array.isArray(columns)
    ? columns.map(column => String(column).trim()).filter(Boolean)
    : String(columns || '').split(',').map(column => column.trim()).filter(Boolean);
  const bindValues = [
    queryStart,
    firstRangeEnd,
    intervalMs,
    queryEnd,
    queryEnd,
    idPrefix,
    idPrefix
  ];
  const currentBucket = buildBucketedLatencyJsonExpression('metrics_history', columnList, sampleOrder);
  let sampleExpression = currentBucket;

  if (oldTableExists) {
    const oldBucket = buildBucketedLatencyJsonExpression('metrics_history_old', columnList, sampleOrder);
    sampleExpression = `COALESCE(
        CASE WHEN ranges.range_start < ? THEN ${oldBucket} END,
        CASE WHEN ranges.range_end > ? THEN ${currentBucket} END
      )`;
    bindValues.push(tableBoundary, tableBoundary);
  }

  return {
    sql: `
      WITH RECURSIVE sample_ranges(range_start, range_end) AS (
        SELECT ?, ?
        UNION ALL
        SELECT
          range_end,
          MIN(range_end + ?, ?)
        FROM sample_ranges
        WHERE range_end < ?
      ),
      id_ranges AS (
        SELECT
          range_start,
          range_end,
          ? + CAST(
            substr(
              strftime(
                '%Y%m%d%H%M%S',
                CAST(range_start / 1000 AS INTEGER),
                'unixepoch'
              ),
              3
            ) AS INTEGER
          ) AS start_id,
          ? + CAST(
            substr(
              strftime(
                '%Y%m%d%H%M%S',
                CAST(range_end / 1000 AS INTEGER),
                'unixepoch'
              ),
              3
            ) AS INTEGER
          ) AS end_id
        FROM sample_ranges
      )
      SELECT ${sampleExpression} AS sample_json
      FROM id_ranges AS ranges
      ORDER BY ranges.range_start ASC
    `,
    bindValues
  };
}

export function buildSparseHistoryQuery({
  columns,
  queryStart,
  queryEnd,
  firstRangeEnd,
  intervalMs,
  idPrefix,
  oldTableExists,
  tableBoundary,
  sampleOrder = 'ASC'
}) {
  const columnList = columns.split(',').map(column => column.trim()).filter(Boolean);
  const jsonColumns = ['timestamp', ...columnList]
    .flatMap(column => [`'${column}'`, column])
    .join(', ');
  const normalizedSampleOrder = String(sampleOrder).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
  const bindValues = [
    queryStart,
    firstRangeEnd,
    intervalMs,
    queryEnd,
    queryEnd,
    idPrefix,
    idPrefix
  ];
  const currentSample = buildSampleJsonExpression('metrics_history', jsonColumns, normalizedSampleOrder);
  let sampleExpression = currentSample;

  if (oldTableExists) {
    const oldSample = buildSampleJsonExpression('metrics_history_old', jsonColumns, normalizedSampleOrder);
    sampleExpression = `COALESCE(
        CASE WHEN ranges.range_start < ? THEN ${oldSample} END,
        CASE WHEN ranges.range_end > ? THEN ${currentSample} END
      )`;
    bindValues.push(tableBoundary, tableBoundary);
  }

  return {
    sql: `
      WITH RECURSIVE sample_ranges(range_start, range_end) AS (
        SELECT ?, ?
        UNION ALL
        SELECT
          range_end,
          MIN(range_end + ?, ?)
        FROM sample_ranges
        WHERE range_end < ?
      ),
      id_ranges AS (
        SELECT
          range_start,
          range_end,
          ? + CAST(
            substr(
              strftime(
                '%Y%m%d%H%M%S',
                CAST(range_start / 1000 AS INTEGER),
                'unixepoch'
              ),
              3
            ) AS INTEGER
          ) AS start_id,
          ? + CAST(
            substr(
              strftime(
                '%Y%m%d%H%M%S',
                CAST(range_end / 1000 AS INTEGER),
                'unixepoch'
              ),
              3
            ) AS INTEGER
          ) AS end_id
        FROM sample_ranges
      )
      SELECT ${sampleExpression} AS sample_json
      FROM id_ranges AS ranges
      ORDER BY ranges.range_start ASC
    `,
    bindValues
  };
}
