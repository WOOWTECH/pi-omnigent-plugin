# 原生 Omnigent 設定分頁

固定上游：agegr/pi-web 0.26.1，commit 5e5d582f24409adcbe4f81cdb22e485f3bc66696，MIT。（0.3.50～0.3.52-antigravity.0 固定 0.25.0，commit 167d493f94a52682f70fe63bbc918cd8792886b7；0.3.49-antigravity.0 以前固定 0.10.0，commit 6fcd7d44981ab51a21d6cd6eb06d361d0e3d3068。）

0.3.53-antigravity.0 把兩份補丁改以 Pi Web 0.26.1 為基底重做：組合補丁從原生版套件已在 CI 建置過的 0.26.1 組合補丁出發，再加上 0.3.52 拿掉首頁提示的修改；單獨補丁是把 0.3.52 的單獨補丁 cherry-pick 到 0.26.1，只有 `package.json`／`package-lock.json` 衝突，採用組合補丁的內容。除了這兩個檔，加上去的內容與 0.3.52 逐行相同。組合補丁另有一段預設關閉的 `PI_WEB_LOOPBACK_HOSTS_ONLY`（在 Agent Connect 的 `lib/request-security.ts`，見 CHANGELOG）。組合補丁只搭配 Agent Connect `0.1.35-antigravity.0`（host patch `42a9327a…`），`compatiblePackageVersions` 為空。

0.3.52-antigravity.0 依本人要求拿掉首頁「Get started」下方的 Omnigent 提示：兩份補丁都不再加 `#get-started-omnigent`、`.get-started-note` 與六語的 `omnigent.getStarted`；設定 › Omnigent 不變；組合補丁的 `e2e/fresh-install-zero-conversation.mjs` 改為檢查首頁沒有提示。Agent Connect 配對不變。

0.3.51-antigravity.0 兩份補丁逐位元組不變，組合補丁改為只搭配 Agent Connect `0.1.34-antigravity.0`：它的 host patch 與 `0.1.33-antigravity.0` 相同（`32bc3ffd…`），只把 Pi SDK 從 `dependencies` 改成由主機提供的 peer，Pi Web 0.25 新對話不再跳相依警告。`compatiblePackageVersions` 仍為空，`0.1.33-antigravity.0` 也拒絕，要退回就兩個一起退回（Omnigent 0.3.50-antigravity.0＋Agent Connect 0.1.33-antigravity.0）。

0.3.50-antigravity.0 把兩份補丁改以 Pi Web 0.25.0 為基底重做，組合補丁只搭配 Agent Connect `0.1.33-antigravity.0`（第一個 host patch 以 0.25.0 為基底的版本），`compatiblePackageVersions` 為空，其他版本一律拒絕。上游已修好而拿掉的部分：`lib/json-response.*`（上游 c7be0e0 #1738 改由 Next 壓縮 JSON）、`app/api/sessions/runtime-route.test.mjs` 的改寫（同一修正）、`lib/codemode-settings.test.mjs` 與 `lib/enabled-models-runtime.test.mjs` 的 SDK 1.4 調整（0.25.0 的 SDK 1.11 測試已涵蓋）、`lib/rpc-manager.ts` 的 `clearExtensionUi` 與 `lib/omnigent-reload.test.mjs`（只有該測試使用）。重做的部分：設定分頁圖示移到 `components/SettingsSectionIcon.tsx`；首頁「Get Started」在 0.25.0 是步驟清單，Omnigent 提示改為清單下方一行 `#get-started-omnigent`；`/omnigent` 加進 proxy matcher，取得 Host／密碼檢查與 `frame-ancestors`；`app/api/plugins` 的輸入驗證與 no-store 保留，並認得 0.25.0 新增的 `disable-extension`／`enable-extension`；新增 ko／ru／ar 三語的 57 個 Omnigent 字串。三份補丁（單獨、組合、Agent Connect host）的 `package.json`／`package-lock.json` 逐位元組相同。


0.3.49-antigravity.0 的組合補丁搭配 Agent Connect `0.1.32-antigravity.0`，也接受 adapter patch 逐位元組相同的 `0.1.31-antigravity.0`（`compatiblePackageVersions`），其他版本一律拒絕。兩份補丁另外固定 12-22 公告的高風險修正版：`es-toolkit@1.53.1`、`hast-util-raw@9.2.2`、`hast-util-from-html@2.1.0`、`parse5@8.1.1`（override）與 `mammoth@1.12.3`。組合補丁的「設定 → Agent Connect」在啟動中每秒查一次狀態（最長 120 秒、不重送），失敗時用外掛的錯誤代碼顯示白話原因；外掛回報 `running` 才算啟動完成（只看背景服務健康不算），所以「服務狀態」一列和「已確認就緒」同時更新，健康之後才失敗的啟動也不會先說就緒；狀態是失敗時，不論是否在追蹤啟動，「服務狀態」一列都帶原因；這些改動只在組合補丁裡，Agent Connect 套件自己的 `host/adapter.patch`（雜湊 `f8149bce…`）不變。

0.3.47-antigravity.0 的組合補丁只搭配 Agent Connect `0.1.31-antigravity.0`。單獨與組合補丁都將 Pi Web 的直接依賴固定在 `semver@7.8.6`，並以 npm override 指定 `@earendil-works/pi-coding-agent@1.4.0` 使用同一版。SDK 發布的相依宣告仍為 `7.8.5`，鎖檔會保留這項宣告。其他需要 semver 6 的工具維持原版本。

驗證時，請將兩份補丁分別套用到上述 0.26.1 commit 的乾淨副本。在各副本執行 `npm ci --ignore-scripts`，再執行 `PI_OMNIGENT_TEST_WEB="$PWD" node --test "$PLUGIN_ROOT/tests/sdk14-consumer.test.mjs"`，其中 `PLUGIN_ROOT` 指向本外掛的原始碼根目錄。測試會從 Pi Web 和 SDK 分別載入 semver，確認版本與解析路徑一致，並以暫存的假套件檢查 SDK 設定。

原生 SettingsPanel 增加 omnigent 分頁；不需要 project。API 固定從伺服器已安裝的插件 root 載入，沿用同源及 web-auth 入口；只回傳白名單摘要，不接受 HTTP code path，不回傳 token 或帳密。GET 不建模型對話；connect 使用 verify:false；verify 須明確觸發；disconnect 須 confirm:true。

adapter-meta 固定 commit 與 patch SHA-256；install-ui 建置、私有保存及原子發佈。--prebuilt-root 會先比對所有來源檔案。已安裝 Paseo 時疊加它當下的已驗證 patch；來源不一致會停止並保留原路由。shared-runtime 的 realWebBeforeOmnigentUi 留存供回退。

已驗證桌面、手機選單、中文、密碼遮罩及切換清空。在測試主機正式安裝並重啟後，原生 Omnigent 分頁位於 MCP 右側，實際登入、取消、重連均通過且 host ID 保持相同。2026-10-25 的實測已確認指定 Pi 模型可收到回覆；這是當日早期紀錄；後續 v0.3.8 三引擎已完成真實對話驗收，結果見商業部署報告。

非 root 容器可能繼承不可寫的 `/tmp/npm-cache`；v0.3.1 固定使用管理目錄內的私有 npm-cache，大小寫 npm 快取環境設定都會覆寫。啟動服務的 PATH 須優先包含 `$HOME/.local/bin`；實測以 deployment 的 pi-web 容器 PATH 串接，重啟後生效。

v0.3.2 原生登入／取消成功後同步刷新專用設定對話；該對話有進行中模型回合或無法查明執行狀態時不刷新。只刷新保存的設定對話，不發模型提示。這避免分頁已登入、舊精靈卻仍要求網址的矛盾狀態。

v0.3.3 固定更新後的 Pi Web lockfile；Next.js 16.4.3、Pi SDK 1.4.0 與相同系列的 core/AI/TUI 可完成正式建置。安裝器在原子發佈前執行 `npm audit --audit-level=high`；既有 Paseo 分頁的整合來源消失時拒絕重建，保留目前路由與來源供維運修復。

回退：同一 Unix 帳號把 shared-runtime/host.json 的 realWeb 還原為 realWebBeforeOmnigentUi，重啟 Pi Web。未知啟動器保留並回報 manual-routing-required，不直接覆蓋。

候選版的歷史測試保留原測試範圍；本次部署只操作一台測試主機。

v0.3.4 結合 Paseo v0.1.4 的固定補丁，以同一份 Pi Web 建置提供 MCP、Omnigent、Paseo 設定分頁；兩個來源及組合補丁均以 SHA-256 驗證。

v0.3.5 將原生設定列的 Paseo 名稱固定顯示為「Paseo」，並在共用 UI CI 加入標籤回歸測試。

v0.3.6 的原生 API 對單一引擎驗證回報該次測試的結果；其它已安裝引擎未驗證時仍維持 `needs-verification`。失敗模型的代碼取自清理後的安全驗證回條，不回傳原始對話或供應商錯誤內容。

v0.3.9 增加 `/omnigent` 直達原生設定頁；獨立及 Omnigent＋Paseo 合併介面均支援。


問題原因與下一步（配合外掛 0.3.30 起的原因碼）：`/api/omnigent` 另外只轉送 `status().issue` 的 `code`、`message`、`hints`（en／zh-TW／zh-CN）與 `action`，以及主機 supervisor 回報的 `state`、`manager`、`managed`、`managerRunning`；`details` 等其他欄位一律不轉送。Settings → Omnigent 依目前語系顯示 hint 並附原因碼；舊外掛沒有 hints 時維持原本的「操作尚未完成 (CODE)」。只有頁面本來就有的操作才有按鈕：`relogin` 打開登入表單、`verify` 送出對話驗證、`retry` 重新讀取狀態；`reset-host-id`、`repair`、`contact-admin` 只顯示文字（例如 NEEDS_RESET_ID 會提示在終端機執行 `omnigent host reset-id --yes`）。`phase` 為 `error` 時不再顯示「Server 已登入」那一句。受管主機（kit）回報的狀態顯示在「主機服務」一列，例如登入過期、主機 ID 屬於另一個帳號。

v0.3.29 共用 Paseo v0.1.13 補丁：Settings → Paseo 在沒有對話也沒選專案時由伺服器自己決定的目錄載入（客戶端指定的目錄仍須在已服務根目錄內）；首頁 Get Started 增加第 3 行純文字提示 Settings → Omnigent；Paseo 分頁可在手機捲動。

v0.3.25 共用 Paseo v0.1.12 補丁；兩個插件都只在 Settings 處理綁定，移除 Paseo 首頁設定對話的建立與自動開啟。舊版 `/paseo/setup` 轉到 Settings → Plugins，不再顯示獨立設定頁。共用安裝器只接受此版本的精確補丁雜湊。

v0.3.24 已移除 Omnigent 首頁自動選取、設定對話 API 與早期互動攔截腳本；Settings → Omnigent 保留完整綁定與模型驗證操作。

v0.3.17 增加首次首頁的 onboarding 自動選取。`GET /api/omnigent/onboarding` 只讀已安裝且原生啟用的插件狀態與保存的 session ID，不呼叫 host／模型或建立對話。首頁只選取該精確 ID，Paseo 共存不影響選擇。ready、disabled、removed、明確 query/cwd/session、tab/workspace/terminal 記憶及草稿都會阻止自動選取。

head script 在 hydration 前記錄輸入、點選、觸控及捲動。等待中的 API 與 catalog 每次完成後重查導航與操作，並在採用前再讀一次生命周期。冷啟動尚未保存 ID 時，最多等待自首次頁面載入起 30 秒、每次完成後隔 1 秒、最多 30 次嘗試；請求不重疊，使用者操作會中止且本次頁面不重試。超過上限後可手動開啟設定對話，或重新造訪未選工作的新首頁。

隔離的 production browser 測試直接載入實際插件／SDK：desktop/mobile 零點擊開啟，既有初始設定提示與空白 URL 欄位可見，且不輸入憑證或發起模型回合。API 測試核對 session 檔案無寫入；瀏覽器核對原始紀錄位元組不變，允許既有 SDK／精靈在正常開啟時追加設定及提示紀錄。Paseo 0.1.7、0.1.8、0.1.9 共用同一份 combined 來源，仍逐版驗證 contributor digest；舊版 prebuilt 若來源不同，`--prebuilt-root` 會拒絕。

0.3.39 起組合補丁只搭配 `@woowtech/pi-paseo` 0.1.24：受管的 Paseo daemon 由 0.11.2 升到 0.17.4，Pi Web 補丁只差一個測試檔（`lib/paseo-name.test.mjs` 改為依外掛的 Paseo 版本），Paseo 的 `host/adapter.patch` 摘要為 `75685c21…`。

0.3.38 的組合補丁只搭配 `@woowtech/pi-paseo` 0.1.23：Paseo 選項改開官方網站 `app.paseo.sh`，內建 `/paseo-web` 網頁與路由移除，Paseo 的 `host/adapter.patch` 因此改變（`2cd41472…`）。

0.3.37 的組合補丁只搭配 `@woowtech/pi-paseo` 0.1.22：設定頁新增「允許代理彼此協作」開關，Paseo 的 `host/adapter.patch` 因此改變（`d98667c0…`）。

0.3.36 的組合補丁搭配 `@woowtech/pi-paseo` 0.1.21，並相容 0.1.20：兩者的 `host/adapter.patch` 逐位元組相同（`814bf6df…`），0.1.21 只修正 Ubuntu 上 pid 檔權限的檢查。

0.3.34 原始碼候選版將共用設定列改為 Agent Connect，保留 `paseo` 內部識別與 Omnigent 分頁。與 `@woowtech/pi-paseo` 0.1.20 的精確補丁搭配，新增 Woowtech Smart／Apporo Smart／Paseo 標的設定、目標專屬配對及尚未重啟時的配對阻擋；先前 0.1.13–0.1.16 不再符合此共用介面的契約。使用 `node bin/verify-combined.mjs ../pi-paseo-plugin` 檢查實際來源。詳見 [跨平台更新順序](../../docs/agent-connect-rollout.md)。
