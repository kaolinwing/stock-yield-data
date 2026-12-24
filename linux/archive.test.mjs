// 封存程式(Node 版)的測試:案例與 Swift 版 Tests/ArchiveCoreTests 相同,兩邊的結果必須一致。
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import {
  ArchiveError, CONSTANTS, ENDPOINTS, archive, canonicalJSON, checkExRight, closeTable, dayText, entry, fromROC,
  keysFrom, open, seal, sign, slimJSON, taiwanDay, verify,
} from './archive.mjs'

// MARK: 測試資料(欄位名稱與官方回應相同;筆數以產生的列補足下限)

const encryptionKey = Buffer.alloc(32, 0x11)
const signingKey = Buffer.alloc(32, 0x22)
const environment = {
  ARCHIVE_ENCRYPTION_KEY: encryptionKey.toString('base64'),
  ARCHIVE_SIGNING_KEY: signingKey.toString('base64'),
}
// 由 Swift 版(CryptoKit)以同樣的測試金鑰產生
const fingerprint = '02d449a31fbb267c'
const publicKey = 'oJql9HpnWYAv+VX43C0qFKXJnSO+l/hkEn/5ODRVpPA='
const swiftSignature = '+Ug+R5g6C3VgwEbb3XwGldAVuC+Huqjz4lT1zX/MWHtSM3LRQYQuu2drqn4jgFjhiD/hUwfHI0lp7t/smPNFCA=='
const swiftSealed = 'U1lEMQEBAAECAwQFBgcICQoLHiSHGbuDJfDUB7/iQvon5BbpcgEHZG4OLBhIpzAM/0FEh629fhdv5msDTnkvT9OtcxgBzvmO4D0Y88SJJwdOL9DTXlC+sJhfB3N0M79c38L2GOdJvSs='

const load = (env, fp = fingerprint, pub = publicKey) => keysFrom(env, fp, pub)
const keys = load(environment)
const json = value => Buffer.from(JSON.stringify(value))
const filler = (count, make) => Array.from({ length: count }, (_, i) => make(i))

const twseSpecial = [
  { Code: '0050', Name: '元大台灣50', ClosingPrice: '56.05' },
  { Code: '2330 ', Name: '台積電', ClosingPrice: '1240.00' },
  { Code: '00625K', Name: '富邦上証+R', ClosingPrice: '' },
]
const twseClose = (date = '1151020', count = 520) => json([
  ...twseSpecial, ...filler(count, i => ({ Code: String(9000 + i), Name: `測試${i}`, ClosingPrice: '10.00' })),
].map(row => ({ Date: date, ...row })))
const tpexClose = (date = '1151021') => json([
  { SecuritiesCompanyCode: '6488', Close: '410.50' }, { SecuritiesCompanyCode: '2724', Close: '----' },
  ...filler(520, i => ({ SecuritiesCompanyCode: String(7000 + i), Close: '20.00' })),
].map(row => ({ Date: date, ...row })))
const twseExRight = (dividend = '1.00') => json([{ Date: '1151106', Code: '0056', CashDividend: dividend }])
const tpexExRight = () => json([{ ExRrightsExDividendDate: '1151105', SecuritiesCompanyCode: '6488' }])

const fails = (message, action) => assert.throws(action, error => {
  assert.ok(error instanceof ArchiveError, String(error))
  assert.equal(error.message, message)
  return true
})

// MARK: 檔案格式

const path = 'close/twse/2026/20261020.bin'
const plaintext = Buffer.from('{"closes":{"0050":"56.05"},"date":"2026-10-20","format":1,"market":"twse"}')

test('讀得出 Swift 版的標準檔', () => {
  assert.deepEqual(open(Buffer.from(swiftSealed, 'base64'), path, keys), plaintext)
})

test('加密往返、檔頭正確、每次 nonce 不同', () => {
  const sealed = seal(plaintext, path, keys)
  assert.deepEqual([...sealed.subarray(0, 6)], [0x53, 0x59, 0x44, 0x31, 1, 1])
  assert.deepEqual(open(sealed, path, keys), plaintext)
  assert.notDeepEqual(seal(plaintext, path, keys), sealed)
})

test('路徑、金鑰、版本不符或被竄改都拒收', () => {
  const sealed = seal(plaintext, path, keys)
  const flip = offset => { const bytes = Buffer.from(sealed); bytes[offset] ^= 1; return bytes }
  const cases = [
    ['搬到別的日期', sealed, 'close/twse/2026/20261021.bin', keys],
    ['錯的金鑰', sealed, path, { ...keys, encryption: Buffer.alloc(32, 0x33) }],
    ['沒有該版本的金鑰', sealed, path, { ...keys, version: 2 }],
    ['tag 被改', flip(sealed.length - 1), path, keys],
    ['密文被改', flip(20), path, keys],
    ['壓縮方式被改', flip(5), path, keys],
    ['截斷', sealed.subarray(0, 10), path, keys],
    ['空檔', Buffer.alloc(0), path, keys],
    ['格式代碼不符', Buffer.concat([Buffer.from('SYD2'), sealed.subarray(4)]), path, keys],
  ]
  for (const [label, file, where, using] of cases) {
    assert.throws(() => open(file, where, using), new ArchiveError(`${where}:檔案毀損或金鑰不符`), label)
  }
})

// MARK: 日期與全表

test('民國日期', () => {
  assert.equal(fromROC('1151020'), 20261020)
  assert.equal(fromROC(' 991231 '), 20101231)
  assert.equal(fromROC('1130229'), 20240229)
  for (const bad of ['', '1150229', '1151301', '1151000', '115/10/20', '11510200', 'abcdefg', undefined, 1151020]) {
    assert.equal(fromROC(bad), null, String(bad))
  }
})

test('台灣日期跨 UTC 午夜', () => {
  assert.equal(taiwanDay(new Date(1_792_513_800_000)), 20261021)
  assert.equal(taiwanDay(new Date(1_792_510_200_000)), 20261020)
  assert.equal(dayText(20260105), '2026-01-05')
})

test('上市收盤:代號去空白、無成交為 null', () => {
  const table = closeTable(twseClose(), 'twse')
  assert.equal(table.dayKey, 20261020)
  assert.equal(table.closes.get('0050'), '56.05')
  assert.equal(table.closes.get('2330'), '1240.00')
  assert.equal(table.closes.get('00625K'), null)
  assert.equal(table.closes.size, 523)
})

test('上櫃收盤:---- 為無成交', () => {
  const table = closeTable(tpexClose(), 'tpex')
  assert.equal(table.dayKey, 20261021)
  assert.equal(table.closes.get('6488'), '410.50')
  assert.equal(table.closes.get('2724'), null)
})

test('異常的收盤全表不收', () => {
  const rows = (count, date) => filler(count, i => ({ Date: date, Code: String(9000 + i), ClosingPrice: '1' }))
  fails('twseClose:只有 103 筆,低於下限', () => closeTable(twseClose('1151020', 100), 'twse'))
  fails('twseClose:資料列日期不一致', () => closeTable(json([...rows(1, '1151017'), ...rows(520, '1151020')]), 'twse'))
  fails('twseClose:資料日期無法解析', () => closeTable(json(rows(520, '1151332')), 'twse'))
  fails('tpexClose:不是 JSON 陣列', () => closeTable(Buffer.from('<html>'), 'tpex'))
  fails('tpexClose:不是 JSON 陣列', () => closeTable(json(filler(520, () => 1)), 'tpex'))
})

test('預告表可為空,不可為物件', () => {
  checkExRight(Buffer.from('[]'), 'twse')
  fails('tpexExRight:不是 JSON 陣列', () => checkExRight(Buffer.from('{"a":1}'), 'tpex'))
})

test('精簡收盤固定輸出:鍵依字串排序,不照數字大小', () => {
  const closes = new Map([['2330', '1240.00'], ['0050', '56.05'], ['00625K', null]])
  assert.equal(slimJSON({ market: 'twse', dayKey: 20261020, closes }).toString(),
    '{"closes":{"0050":"56.05","00625K":null,"2330":"1240.00"},"date":"2026-10-20","format":1,"market":"twse"}')
})

// MARK: 金鑰、索引、簽章

test('讀入相符的金鑰(前後空白可)', () => {
  const loaded = load({ ...environment, ARCHIVE_ENCRYPTION_KEY: ` ${environment.ARCHIVE_ENCRYPTION_KEY}\n` })
  assert.deepEqual(loaded.encryption, encryptionKey)
  assert.equal(loaded.version, CONSTANTS.keyVersion)
})

test('金鑰錯誤', () => {
  const encryption = 'ARCHIVE_ENCRYPTION_KEY', signing = 'ARCHIVE_SIGNING_KEY'
  fails(`缺少環境變數 ${encryption}`, () => load({ [signing]: environment[signing] }))
  fails(`缺少環境變數 ${signing}`, () => load({ ...environment, [signing]: '' }))
  fails(`${encryption} 格式錯誤`, () => load({ ...environment, [encryption]: 'not base64!' }))
  fails(`${encryption} 格式錯誤`, () => load({ ...environment, [encryption]: `!${environment[encryption]}` }))
  fails(`${encryption} 格式錯誤`, () => load({ ...environment, [encryption]: Buffer.alloc(16).toString('base64') }))
  fails(`${encryption} 與程式內建的公開指紋不符`, () => load(environment, '0000000000000000'))
  fails(`${signing} 與程式內建的公開指紋不符`, () => load(environment, fingerprint, Buffer.alloc(32).toString('base64')))
})

test('內建的公開常數與 Swift 版相同', () => {
  const swift = readFileSync(new URL('../Sources/ArchiveCore/Keys.swift', import.meta.url), 'utf8')
  assert.ok(swift.includes(`encryptionKeyFingerprint = "${CONSTANTS.fingerprint}"`))
  assert.ok(swift.includes(`signingPublicKey = "${CONSTANTS.publicKey}"`))
  assert.ok(swift.includes(`encryptionKeyVersion: UInt8 = ${CONSTANTS.keyVersion}\n`))
})

test('網址與 Swift 版相同', () => {
  const swift = readFileSync(new URL('../Sources/ArchiveCore/Endpoints.swift', import.meta.url), 'utf8')
  for (const [name, url] of Object.entries(ENDPOINTS)) assert.ok(swift.includes(`case .${name}: URL(string: "${url}")!`), name)
})

test('索引固定輸出', () => {
  assert.equal(canonicalJSON({
    updatedAt: '2026-10-21T05:10:00Z', keyVersion: 1, format: 1, files: {
      'exright/tpex/2026/20261021.bin': { sha256: 'bb', bytes: 2 }, 'close/twse/2026/20261020.bin': { sha256: 'aa', bytes: 1 },
    },
  }), '{"files":{"close/twse/2026/20261020.bin":{"bytes":1,"sha256":"aa"},"exright/tpex/2026/20261021.bin":{"bytes":2,"sha256":"bb"}},"format":1,"keyVersion":1,"updatedAt":"2026-10-21T05:10:00Z"}')
})

test('檔案雜湊與大小', () => {
  assert.deepEqual(entry(Buffer.from('abc')),
    { sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', bytes: 3 })
})

test('簽章:自己簽的與 Swift 版簽的都驗得過,其餘不過', () => {
  const data = Buffer.from('index')
  const signature = sign(data, keys)
  assert.ok(verify(data, signature, publicKey))
  assert.ok(verify(data, `${swiftSignature}\n`, publicKey))
  assert.ok(!verify(Buffer.from('index!'), signature, publicKey))
  assert.ok(!verify(data, signature, CONSTANTS.publicKey))
  assert.ok(!verify(data, 'garbage', publicKey))
  assert.ok(!verify(data, '', publicKey))
})

test('repo 現有索引:簽章有效、重新輸出逐位元組相同', () => {
  const index = readFileSync(new URL('../v1/index.json', import.meta.url))
  assert.ok(verify(index, readFileSync(new URL('../v1/index.sig', import.meta.url), 'utf8'), CONSTANTS.publicKey))
  assert.equal(canonicalJSON(JSON.parse(index)), index.toString())
})

// MARK: 一次封存

const noon = new Date(1_792_559_400_000) // 台灣 2026-10-21 13:10
const later = hours => new Date(noon.getTime() + hours * 3_600_000)
let folder, root, responses, calls

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'archive-test-'))
  root = join(folder, 'v1')
  calls = {}
  responses = {
    twseClose: [200, twseClose()], tpexClose: [200, tpexClose()],
    twseExRight: [200, twseExRight()], tpexExRight: [200, tpexExRight()],
  }
})
afterEach(() => rmSync(folder, { recursive: true }))

const get = async url => {
  const name = Object.keys(ENDPOINTS).find(key => ENDPOINTS[key] === url)
  calls[name] = (calls[name] ?? 0) + 1
  if (responses[name] instanceof Error) throw responses[name]
  const [status, data] = responses[name]
  return { status, data }
}
const run = (now = noon) => archive({ root, keys, get, now, retryDelay: 0 })
const read = file => readFileSync(join(root, file))
const readIndex = () => JSON.parse(read('index.json'))
const firstDay = [
  'close/twse/2026/20261020.bin', 'raw/close/twse/2026/20261020.bin',
  'close/tpex/2026/20261021.bin', 'raw/close/tpex/2026/20261021.bin',
  'exright/twse/2026/20261021.bin', 'exright/tpex/2026/20261021.bin',
]

test('第一次:寫出六個檔與已簽章的索引,不留暫存檔', async () => {
  const report = await run()
  assert.deepEqual(report, { written: firstDay, unchanged: [], errors: [] })
  assert.deepEqual(open(read(firstDay[1]), firstDay[1], keys), twseClose(), '原檔原封不動')
  assert.deepEqual(open(read(firstDay[5]), firstDay[5], keys), tpexExRight())
  const slim = JSON.parse(open(read(firstDay[2]), firstDay[2], keys))
  assert.equal(slim.date, '2026-10-21')
  assert.equal(slim.closes['6488'], '410.50')

  const index = readIndex()
  assert.deepEqual(Object.keys(index.files), [...firstDay].sort())
  for (const file of firstDay) assert.deepEqual(index.files[file], entry(read(file)), file)
  assert.equal(index.updatedAt, '2026-10-21T05:10:00Z')
  assert.equal(index.format, 1)
  assert.equal(index.keyVersion, 1)
  assert.ok(verify(read('index.json'), read('index.sig').toString(), publicKey))
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(item => item.isFile())
  assert.equal(files.length, 8)
})

test('同內容不重寫,索引不變', async () => {
  await run()
  const before = [read('index.json'), read(firstDay[0])]
  const report = await run(later(7))
  assert.deepEqual(report.written, [])
  assert.equal(report.unchanged.length, 6)
  assert.deepEqual([read('index.json'), read(firstDay[0])], before)
})

test('新的一天只加新檔', async () => {
  await run()
  responses.twseClose = [200, twseClose('1151021')]
  const report = await run(later(1))
  assert.deepEqual(report.written, ['close/twse/2026/20261021.bin', 'raw/close/twse/2026/20261021.bin'])
  assert.equal(Object.keys(readIndex().files).length, 8)
  assert.equal(readIndex().updatedAt, '2026-10-21T06:10:00Z')
})

test('同一天預告表有變就更新', async () => {
  await run()
  responses.twseExRight = [200, twseExRight('1.001')]
  assert.deepEqual((await run(later(1))).written, [firstDay[4]])
  assert.deepEqual(open(read(firstDay[4]), firstDay[4], keys), twseExRight('1.001'))
})

test('單表失敗不影響其他,重試 3 次', async () => {
  responses.tpexClose = [503, Buffer.alloc(0)]
  responses.tpexExRight = new Error('斷線')
  const report = await run()
  assert.deepEqual(report.errors.map(error => error.message), ['tpexClose:HTTP 503', 'tpexExRight:網路錯誤 斷線'])
  assert.equal(report.written.length, 3)
  assert.ok(!existsSync(join(root, firstDay[2])))
  assert.deepEqual(calls, { twseClose: 1, tpexClose: 3, twseExRight: 1, tpexExRight: 3 })
})

test('異常的表連原檔也不存', async () => {
  responses.twseClose = [200, twseClose('1151020', 10)]
  const report = await run()
  assert.deepEqual(report.errors.map(error => error.message), ['twseClose:只有 13 筆,低於下限'])
  assert.ok(!existsSync(join(root, firstDay[1])))
})

test('索引簽章無效就中止,不寫任何檔', async () => {
  await run()
  writeFileSync(join(root, 'index.sig'), 'AAAA')
  responses.twseClose = [200, twseClose('1151021')]
  await assert.rejects(run(later(1)), new ArchiveError('index.json:檔案毀損或金鑰不符'))
  assert.ok(!existsSync(join(root, 'close/twse/2026/20261021.bin')))
})

test('已損壞的檔會重寫', async () => {
  await run()
  writeFileSync(join(root, firstDay[0]), randomBytes(100))
  assert.deepEqual((await run(later(1))).written, [firstDay[0]])
  assert.deepEqual(readIndex().files[firstDay[0]], entry(read(firstDay[0])))
})
