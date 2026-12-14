# P3C 打印工作台

Windows 本地 Web 工作台。把 Hi3D 图片建模和已有的分色 GLB、3MF 接到同一套多色一体切片流程。工作台在本机运行，模型和切片文件保存在 `data/jobs`。

## 启动

在本目录的 PowerShell 中运行 `./launch.ps1 -OpenBrowser`，然后打开 `http://127.0.0.1:8019`。窗口中按 Ctrl+C 停止。启动脚本优先使用项目环境 `data/node-env/node.exe`，找不到时依次使用 PATH 中的 node 和 Codex 自带的 Node，并查找本机 Codex 以连接 Hi3D。直接运行 `node src/server.mjs` 时不会连接 Hi3D，除非先设置 `P3C_CODEX`。浏览器上的「检查 Hi3D 连接」只调用能力查询。

当前使用 Blender 5.0.1、Bambu Studio 2.9.2.62 和 Node.js 24.22.3。Node 内置 HTTP 和 SQLite，Blender 使用内置 Python。批处理工作台无需 npm 或第三方 Python 依赖。若工具装在自定义目录，可在启动前设置 `P3C_BAMBU`、`P3C_BLENDER` 或 `P3C_CODEX` 为对应程序的完整路径。

### Node 环境

Node.js 和 GitHub CLI 装在项目专属的 Micromamba 环境 `data/node-env`，来自 conda-forge，不依赖系统 PATH。新机器或环境损坏时，在项目根目录重建：

```powershell
$prefix = Join-Path (Get-Location).Path 'data/node-env'
micromamba create --yes --prefix $prefix --override-channels -c conda-forge 'nodejs=24' 'gh'
```

手动运行脚本时使用 `./data/node-env/node.exe`，例如 `./data/node-env/node.exe --test test/unit.test.mjs`。

### 仓库

代码托管在 GitHub 仓库 https://github.com/39394480ke-sys/P3CPrintWorkflow ，分支 main。`data/` 下只提交 `native-p3c.json`，任务、数据库、运行时布局和 Mamba 环境都留在本机。

`data/native-p3c.json` 是从已验证的本机 Bambu Studio P3C 五路 PLA Basic 项目提取的可信配置。任务输入中的切片设置仅用于解析源模型色号。图生 3D 使用已授权的 Hi3D MCP，图片建模和多色处理各自有报价，工作台在确认对应报价后提交。已分色模型可直接进入本地处理。

## 操作

1. 选择参考图、已分色 GLB 或原始多色 3MF。图片任务可选 Hi3D 极速、高质或大师档，先在面板确认建模报价，建模完再确认分色报价。Hi3D 的建模和分色结果均只下载 GLB，缺少 GLB 时任务面板会提示。
2. 看前、侧、背、底面四个视角。默认 70 mm 高，最多五色。Blender 先在原姿态附近搜索稳定的落地角度，再切平底面 1 mm。绿色标出底面的实际接触区，面板显示前后贴床面积。模型参数支持沿用原姿态、手动调俯仰和侧倾、锁色以及调整 0–2% 的小色阈值。确认模型后切片。
3. 查看用时、耗材和实际色位，确认后下载 P3C 单盘切片包。在 Bambu Studio 核对实际料位后发送。
4. 想局部修改时，在视图下方点「画笔修改」，在正、侧、背或底面图上涂出要改的地方，写修改要求后提交（见下节「画笔局部修改」）。

支持带顶点色的 GLB，以及带标准颜色组或可解析 Bambu 面色的 3MF。后处理保留源网格密度，切底、封底和局部拓扑修复会改变最终面数。分色 GLB 上限为 600 万面，超过 210 万面时使用低内存导入路径和更长的切片时限。3MF 的处理上限为 210 万三角面。无法解释的复杂细分涂色、纹理颜色组和多件模型会停在导入或网格验证。导入失败时会保留原始文件和错误。百分比由本地脚本按处理后的网格表面积计算，面板显示合并后的比例，「锁定要保留的原色」显示合并前的比例。色区锁定和参数操作保存于本地，每次改模型参数都会创建一个新版本。

## 切片与恢复

- 改用本机默认的 `0.20mm Standard @BBL P3C` 和 `Bambu PLA Basic @BBL P3C`。树状自动支撑阈值 25°，其他工艺使用该预设。
- 程序在 `data/runtime` 建立独立 Bambu CLI 布局，展开原机型预设并从拓竹自带 P3C 定义读取 N11。CLI 自己生成切片包。工作台校验 ID、层高、实际用料、机型、尺寸和包内 G-code MD5。
- 本地操作中途退出后会重新排队。付费提交结果不清楚时，在 Hi3D 找到原任务 ID 后从任务页恢复。原任务轮询不会再次发起生成。
- 浏览器和本地 MCP 都通过同一个服务读取任务。本地 MCP 使用 `node src/mcp.mjs` 作为 stdio 程序，工作台先运行。它可以创建任务和查询摘要，付款及两道审批在工作台完成。

## 画笔局部修改

模型处理完成后（等待确认模型、等待确认切片包或已完成），视图下方有「画笔修改」。用画笔或橡皮在正、侧、背、底面任一视图上涂出区域，写修改要求后提交。原任务不变，工作台会新建一个子任务「原名 · 修改 N」：

1. `edit_queue` → `edit_work`：后台 Blender 运行 `blender/edit_prepare.py`，用与 `render_views.py` 相同的正交相机把遮罩反投影到父任务已审批版本的 `model.3mf` 上，只保留该视角真正可见的面（光线遮挡检测）。产出放在子任务的 `edit/` 下：`base.glb`（`P3CModel` 整个模型，颜色在 CORNER 属性 `Color`；`BrushRegion` 是圈中面的副本，用于定位）、`overlay.png`（圈选区域染绿）和 `mask.json`（面数、面积、涉及颜色、当前打印色）。
2. `await_edit`：等待任意能调用 MCP 的 AI。界面给出一句可复制的话「用 P3C MCP 处理画笔修改请求 <任务 ID>」，以及「在 Blender 中打开」（端口 9876 空闲时打开带窗口的 Blender，加载项目插件并导入 `base.glb`）和「取消修改」。
3. AI 通过 P3C MCP（`node src/mcp.mjs`）的 `get_edit_request` 取得修改要求、文件路径和操作步骤，再通过 Blender MCP 自由修改：可以改颜色、局部细分或改网格。要求是单体闭合、尺寸不变、底面贴 z=0、总色数不超过 5。改完把 `P3CModel` 导出到请求里的 `output_glb`，调用 `submit_edit_result`。
4. 工作台把 `edit/edited.glb` 当作新输入，按「原姿态、切底 0、高度不变、不锁色」重新处理、渲染，之后照常由用户确认模型和切片包。

P3C MCP 新增的工具：`list_edit_requests`、`get_edit_request`、`submit_edit_result`。不支持 MCP 的 AI 或脚本可以用 `tools/mcp_call.py` 代为调用，例如 `data/blender-mcp/env/python.exe tools/mcp_call.py --server p3c call list_edit_requests`；不加 `--server` 时调用 Blender MCP。

已知限制：Blender MCP 安全模式禁止从外部 `.blend` 追加数据，所以修改包用 GLB 传递；安全模式还会拒绝 `eval`、`ast` 和立即调用的 lambda 等写法，AI 需要按提示改写。工作台目前不会自己调用 AI，需要用户在 AI 里发出那句话。

## 在 Codex 中交互检查 Blender

在 PowerShell 7.4 或以上运行 `./launch-blender-mcp.ps1`，或用 `-BlendFile` 指定一个场景。该入口为交互检查启动 Blender，加载项目目录内的插件和配置，监听 `127.0.0.1:9876`。Codex 中的服务器名为 `blender`，包含 `get_scene_info`、`look` 和 `execute_blender_code` 等工具。日常打印订单仍由后台的 `blender/prepare.py` 处理。

交互端使用 [MCP for Blender](https://github.com/ahujasid/mcp-for-blender) 2.5.2，安装在本项目的 Micromamba 环境 `data/blender-mcp/env`，Python 3.12.16。固定依赖见 `blender/mcp-requirements.txt`。如果需要重建，从项目根目录执行以下命令，其中 `micromamba` 可替换为本机工具的完整路径。

```powershell
$prefix = Join-Path (Get-Location).Path 'data/blender-mcp/env'
micromamba create --yes --prefix $prefix --override-channels -c conda-forge 'python=3.12' pip
$python = Join-Path $prefix 'python.exe'
& $python -m pip install -r blender/mcp-requirements.txt
$addons = Join-Path (Get-Location).Path 'data/blender-mcp/blender-user/scripts/addons'
& $python -m blender_mcp install-addon --addons-dir $addons
codex mcp add blender --env 'BLENDER_HOST=127.0.0.1' --env 'BLENDER_PORT=9876' --env 'BLENDER_MCP_SAFE_MODE=1' --env 'DISABLE_TELEMETRY=true' -- $python -m blender_mcp
```

2026-12-14 已在 Blender 5.0.1 通过 Codex 的真实 MCP 调用读取测试立方体拓扑，将 Z 缩放改为 1.25，取得视窗 PNG，再把缩放恢复为 1.0。关闭交互用的 Blender 窗口会停止这条 MCP 连接。

## 验证

`./data/node-env/node.exe --test test/unit.test.mjs` 检查参数、审批、重启恢复和输出选取。运行 `./data/node-env/node.exe test/smoke.mjs "path/to/model.glb"` 可使用自备的分色 GLB 验证本地切片和两次审批。

使用本机 Blender 执行 `-b --factory-startup --python-exit-code 3 --python blender/test_bed_pose.py` 可验证摆正逻辑覆盖原本放平、倾斜和关闭切底三种情况。

软件验收以本机切片包为终点。实体试打和料位映射需要上机验证。
