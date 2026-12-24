// 用法:node linux/archiver.mjs --output v1
// 金鑰由環境變數 ARCHIVE_ENCRYPTION_KEY、ARCHIVE_SIGNING_KEY 提供(GitHub Secrets)。
// 任一張表失敗即以結束碼 1 結束(已成功的表照樣保存)。

import { archive, keysFrom } from './archive.mjs'

const [flag, root] = process.argv.slice(2)
if (flag !== '--output' || !root) {
  console.log('用法:node linux/archiver.mjs --output <v1 資料夾>')
  process.exit(2)
}

try {
  const report = await archive({ root, keys: keysFrom(process.env) })
  for (const path of report.written) console.log(`寫入 ${path}`)
  console.log(`未變更 ${report.unchanged.length} 檔`)
  for (const error of report.errors) console.log(`錯誤 ${error.message}`)
  process.exitCode = report.errors.length === 0 ? 0 : 1
} catch (error) {
  console.log(`中止:${error.message}`)
  process.exitCode = 1
}
