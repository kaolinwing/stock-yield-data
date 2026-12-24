// 每日公開資料封存(Node 版,供 Linux 執行機使用);只用 Node 內建模組,零第三方套件。
// 行為與輸出必須和 Swift 版 Sources/ArchiveCore 相同:改任何一邊都要同時改另一邊與兩邊的測試。
//
// 封存檔格式:"SYD1"(4 bytes)| 金鑰版本(1)| 壓縮方式(1,1 = zlib 的 raw DEFLATE)| nonce(12)| 密文 | tag(16)
// 附加驗證資料(AAD)= 前 6 bytes 檔頭 + 檔案相對於 v1/ 的路徑。

import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, randomBytes, sign as signRaw, verify as verifyRaw,
} from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

/** 金鑰版本、加密金鑰的公開指紋、簽章公鑰(皆為公開資訊;Secret 貼錯就不寫任何檔)。 */
export const CONSTANTS = {
  keyVersion: 1,
  fingerprint: 'd3e647afd9c7d9dc',
  publicKey: 'qA5L0jy/j3JesyZkyJEDomF9iZq6oE/IDboJEr3nOFc=',
}

/** 四張官方 OpenAPI 全表(固定網址、不帶參數)。 */
export const ENDPOINTS = {
  twseClose: 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL',
  tpexClose: 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes',
  twseExRight: 'https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL',
  tpexExRight: 'https://www.tpex.org.tw/openapi/v1/tpex_exright_prepost',
}

const MARKETS = ['twse', 'tpex']
/** 收盤全表的最少筆數;低於此數視為官方產檔異常,不存。 */
const MINIMUM_CLOSE_ROWS = 500

/** 預期內的失敗;訊息會出現在公開的執行紀錄,不可含金鑰或回應內容。 */
export class ArchiveError extends Error {}

const corrupt = path => new ArchiveError(`${path}:檔案毀損或金鑰不符`)

// MARK: - 檔案格式

const HEADER = 6, NONCE = 12, TAG = 16

export function seal(plaintext, path, keys) {
  const header = Buffer.from([...Buffer.from('SYD1'), keys.version, 1])
  const nonce = randomBytes(NONCE)
  const cipher = createCipheriv('aes-256-gcm', keys.encryption, nonce)
  cipher.setAAD(Buffer.concat([header, Buffer.from(path)]))
  return Buffer.concat([header, nonce, cipher.update(deflateRawSync(plaintext)), cipher.final(), cipher.getAuthTag()])
}

export function open(file, path, keys) {
  const header = file.subarray(0, HEADER)
  if (file.length <= HEADER + NONCE + TAG || header.toString('latin1', 0, 4) !== 'SYD1' ||
      header[4] !== keys.version || header[5] !== 1) throw corrupt(path)
  try {
    const nonce = file.subarray(HEADER, HEADER + NONCE)
    const decipher = createDecipheriv('aes-256-gcm', keys.encryption, nonce, { authTagLength: TAG })
    decipher.setAAD(Buffer.concat([header, Buffer.from(path)]))
    decipher.setAuthTag(file.subarray(-TAG))
    return inflateRawSync(Buffer.concat([decipher.update(file.subarray(HEADER + NONCE, -TAG)), decipher.final()]))
  } catch {
    throw corrupt(path)
  }
}

// MARK: - 日期

/** 民國日期(6 或 7 位數字)→ yyyymmdd;格式或日期不合法回傳 null。 */
export function fromROC(text) {
  const digits = typeof text === 'string' ? text.trim() : ''
  if (!/^\d{6,7}$/.test(digits)) return null
  const year = Number(digits.slice(0, -4)) + 1911, month = Number(digits.slice(-4, -2)), day = Number(digits.slice(-2))
  const date = new Date(Date.UTC(year, month - 1, day))
  if (year < 1912 || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return year * 10_000 + month * 100 + day
}

/** 某一時刻在台灣的日期(台灣固定 UTC+8,沒有日光節約時間)。 */
export function taiwanDay(date) {
  return Number(new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', ''))
}

export function dayText(dayKey) {
  const text = String(dayKey)
  return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6)}`
}

// MARK: - 全表

function rows(data, name) {
  let value
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
  } catch { /* 下面一併處理 */ }
  if (!Array.isArray(value) || !value.every(row => row !== null && typeof row === 'object' && !Array.isArray(row))) {
    throw new ArchiveError(`${name}:不是 JSON 陣列`)
  }
  return value
}

/** 檢查收盤全表,回傳資料日期與「代號 → 官方收盤字串(當日無成交為 null)」。 */
export function closeTable(data, market) {
  const name = `${market}Close`
  const table = rows(data, name)
  if (table.length < MINIMUM_CLOSE_ROWS) throw new ArchiveError(`${name}:只有 ${table.length} 筆,低於下限`)
  const [codeKey, closeKey] = market === 'twse' ? ['Code', 'ClosingPrice'] : ['SecuritiesCompanyCode', 'Close']
  const text = value => typeof value === 'string' ? value.trim() : ''
  const days = new Set(), closes = new Map()
  for (const row of table) {
    const day = fromROC(row.Date)
    if (day === null) throw new ArchiveError(`${name}:資料日期無法解析`)
    days.add(day)
    const code = text(row[codeKey]), close = text(row[closeKey])
    if (code) closes.set(code, /^\d+(\.\d+)?$/.test(close) ? close : null)
  }
  if (days.size !== 1) throw new ArchiveError(`${name}:資料列日期不一致`)
  return { market, dayKey: [...days][0], closes }
}

/** 預告表只檢查是 JSON 陣列(可能為空),內容原樣保存。 */
export function checkExRight(data, market) {
  rows(data, `${market}ExRight`)
}

/** 固定輸出:鍵依字串排序,同內容一定得到同位元組。不用 JSON.stringify 整個物件:它會把像數字的代號排到前面。 */
export function canonicalJSON(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  const entries = value instanceof Map ? [...value] : Object.entries(value)
  entries.sort(([a], [b]) => a < b ? -1 : 1)
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJSON(item)}`).join(',')}}`
}

export function slimJSON({ market, dayKey, closes }) {
  return Buffer.from(canonicalJSON({ format: 1, market, date: dayText(dayKey), closes }))
}

// MARK: - 金鑰與簽章

/** Ed25519 的 32 bytes 原始金鑰 → Node 需要的 DER(固定前綴)。 */
const privateKey = raw => createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), raw]), format: 'der', type: 'pkcs8',
})
const publicKeyFrom = base64 => createPublicKey({
  key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(base64, 'base64')]), format: 'der', type: 'spki',
})

export function keysFrom(environment, fingerprint = CONSTANTS.fingerprint, publicKey = CONSTANTS.publicKey) {
  const decode = name => {
    const text = environment[name]?.trim()
    if (!text) throw new ArchiveError(`缺少環境變數 ${name}`)
    const raw = Buffer.from(text, 'base64')
    // Buffer.from 會略過不合法的字元,所以要再編碼回去比對
    if (raw.length !== 32 || raw.toString('base64') !== text) throw new ArchiveError(`${name} 格式錯誤`)
    return raw
  }
  const mismatch = name => new ArchiveError(`${name} 與程式內建的公開指紋不符`)
  const encryption = decode('ARCHIVE_ENCRYPTION_KEY'), signing = privateKey(decode('ARCHIVE_SIGNING_KEY'))
  if (sha256(encryption).slice(0, 16) !== fingerprint) throw mismatch('ARCHIVE_ENCRYPTION_KEY')
  const derived = createPublicKey(signing).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
  if (derived !== publicKey) throw mismatch('ARCHIVE_SIGNING_KEY')
  return { version: CONSTANTS.keyVersion, encryption, signing, publicKey }
}

export const sign = (data, keys) => signRaw(null, data, keys.signing).toString('base64')

export function verify(data, signature, publicKey) {
  const raw = Buffer.from(signature.trim(), 'base64')
  return raw.length === 64 && verifyRaw(null, data, publicKeyFrom(publicKey), raw)
}

// MARK: - 索引

const sha256 = data => createHash('sha256').update(data).digest('hex')

export const entry = file => ({ sha256: sha256(file), bytes: file.length })

// MARK: - 一次封存

export async function fetchTable(url) {
  const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(60_000) })
  return { status: response.status, data: Buffer.from(await response.arrayBuffer()) }
}

/**
 * 抓四張全表 → 檢查 → 加密寫檔(同內容不重寫)→ 有變更才更新並簽章索引。
 * 各表互不影響:一張失敗照樣保存其他張,錯誤列在回傳值。`root` 為封存的 v1/ 資料夾。
 */
export async function archive({ root, keys, get = fetchTable, now = new Date(), attempts = 3, retryDelay = 15_000 }) {
  const readIfExists = path => {
    try {
      return readFileSync(join(root, path))
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }
  const write = (path, data) => {
    const target = join(root, path), temporary = `${target}.tmp`
    mkdirSync(dirname(target), { recursive: true })
    try {
      writeFileSync(temporary, data)
      renameSync(temporary, target)
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    }
  }

  const index = loadIndex(readIfExists, keys)
  const report = { written: [], unchanged: [], errors: [] }

  const store = (path, plaintext) => {
    const existing = readIfExists(path)
    const same = existing !== null && isSame(existing, path, plaintext, keys)
    const file = same ? existing : seal(plaintext, path, keys)
    const item = entry(file), known = index.files[path]
    if (same && known?.sha256 === item.sha256 && known.bytes === item.bytes) {
      report.unchanged.push(path)
      return
    }
    if (!same) write(path, file)
    index.files[path] = item
    report.written.push(path)
  }

  const download = async name => {
    let lastError
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const { status, data } = await get(ENDPOINTS[name])
        if (status === 200) return data
        lastError = new ArchiveError(`${name}:HTTP ${status}`)
      } catch (error) {
        lastError = new ArchiveError(`${name}:網路錯誤 ${error.cause?.code ?? error.message}`)
      }
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, retryDelay))
    }
    throw lastError
  }

  const guarded = async action => {
    try {
      await action()
    } catch (error) {
      if (!(error instanceof ArchiveError)) throw error
      report.errors.push(error)
    }
  }

  const file = (kind, market, day) => `${kind}/${market}/${String(day).slice(0, 4)}/${day}.bin`
  for (const market of MARKETS) {
    await guarded(async () => {
      const data = await download(`${market}Close`)
      const table = closeTable(data, market)
      store(file('close', market, table.dayKey), slimJSON(table))
      store(file('raw/close', market, table.dayKey), data)
    })
  }
  for (const market of MARKETS) {
    await guarded(async () => {
      const data = await download(`${market}ExRight`)
      checkExRight(data, market)
      store(file('exright', market, taiwanDay(now)), data)
    })
  }

  if (report.written.length > 0) {
    index.updatedAt = now.toISOString().replace(/\.\d+Z$/, 'Z')
    const encoded = Buffer.from(canonicalJSON(index))
    write('index.json', encoded)
    write('index.sig', sign(encoded, keys))
  }
  return report
}

function isSame(existing, path, plaintext, keys) {
  try {
    return open(existing, path, keys).equals(plaintext)
  } catch {
    return false
  }
}

/** 既有索引的簽章必須有效,否則中止(不在可疑的索引上繼續累積)。 */
function loadIndex(readIfExists, keys) {
  const data = readIfExists('index.json')
  if (data === null) return { format: 1, keyVersion: keys.version, updatedAt: '', files: {} }
  if (!verify(data, readIfExists('index.sig')?.toString() ?? '', keys.publicKey)) throw corrupt('index.json')
  return JSON.parse(data)
}
