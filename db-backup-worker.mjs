import { DatabaseSync } from 'node:sqlite'
import { createReadStream, createWriteStream, statSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { parentPort, workerData } from 'node:worker_threads'

async function runSnapshotAndCompress() {
  const { dbPath, tempSqlite, tempGz, level = 6 } = workerData || {}
  const check = workerData.monitor ? 'SELECT 1 FROM config LIMIT 1' : 'SELECT 1 FROM kv_documents LIMIT 1'
  const srcDb = new DatabaseSync(dbPath)
  try {
    srcDb.exec('PRAGMA busy_timeout = 10000;')
    if (!srcDb.prepare(check).get()) {
      return { skipped: true, reason: 'empty-database' }
    }
    srcDb.prepare('VACUUM INTO ?').run(tempSqlite)
  } finally {
    srcDb.close()
  }

  const snapshot = new DatabaseSync(tempSqlite, { readOnly: true })
  try {
    if (!snapshot.prepare(check).get()) {
      return { skipped: true, reason: 'empty-database' }
    }
  } finally {
    snapshot.close()
  }

  const rawBytes = statSync(tempSqlite).size
  await pipeline(
    createReadStream(tempSqlite),
    createGzip({ level }),
    createWriteStream(tempGz, { mode: 0o600 }),
  )
  const gzBytes = statSync(tempGz).size
  return { skipped: false, rawBytes, gzBytes }
}

try {
  const res = await runSnapshotAndCompress()
  parentPort?.postMessage({ ok: true, ...res })
} catch (error) {
  parentPort?.postMessage({
    ok: false,
    error: error?.message || String(error),
    code: error?.code || '',
  })
}
