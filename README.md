# EVT – Embroidery Vector Tool

把草图、插画、照片和纹样转换成干净的刺绣用矢量文件（SVG，可在 Illustrator 中打开）。
界面风格与 VSPT 保持一致。

当前进度：**第 4 步（转矢量并导出 SVG）**

- 第 1 步：图片导入、真实尺寸识别、画布缩放、参考图、保存/载入设置
- 第 2 步：分色
  - **Colors 模式**：从颜色直方图自动找主色（边缘像素不参与统计，避免边缘的过渡色变成多余的颜色）；颜色数可选 Auto 或指定数量；“Merge Similar”控制相近颜色合并
  - **Tones 模式**：按明暗分层（适合黑猫这类照片），在直方图上拖动分界线调整
  - **Smoothing（保边平滑）**：先去掉细小纹理（点彩、纸纹、噪点），再用“滚动引导滤波”在区域内部平滑、在真实边界处停下：不跨边界混色，边缘不会出现一圈圈的过渡色，区域内的明暗变化保留。数值（mm）= 小于这个尺寸的细节会被抹平
  - **Edge Sensitivity**：颜色变化超过多少才算边界。数值越低保留越多细节，越高越平滑
  - **Clean Edges（Auto / On / Off）**：On 去掉边缘的过渡色（环、光晕、过渡带），颜色只从平坦区域统计，适合干净的图形；Off 保留全部细节、颜色从所有像素统计，适合照片（草、毛发、细笔触）。Auto：颜色数为 Auto 时开启，手动选颜色数时关闭（与 Illustrator Image Trace 的效果接近）
  - **Smoothing 设为 0 = 完全不平滑**；只有 Auto 时才会额外去除细小纹理
  - 手动选择的颜色数一定会得到这个数量的颜色
  - **边缘过渡圈清除**：边缘上如果是两侧颜色的混合色，就分给更接近的一侧，使边界一刀切开
  - **调色板**：显示每个颜色的面积；鼠标悬停高亮该颜色的位置；锁定、删除、多选合并、吸管取色、重新识别
  - **吸管取色**：取色时自动显示原图，光标旁有放大镜，显示光标附近的原图像素和“将要添加”的颜色；拖动仍可平移、滚轮缩放，Esc 取消
  - **按住空格键**：随时临时查看原图，松开回到分色预览
- 第 4 步：转矢量并导出 SVG
  - **共享边界**：相邻区域共用同一条边界，只计算一次，所以区域之间没有缝、也不重叠
  - **Simplify（mm）**：路径允许偏离像素轮廓的距离。数值越大，锚点越少、形状越简单（风景测试图：0.4 mm 约 4.8 万锚点，1 mm 约 2.9 万）
  - **Corner Angle（°）**：比这个更急的转弯保留尖角，其余变成平滑曲线
  - **Smooth Curves**：关闭后输出直线多边形
  - **Vector Preview / Outline View**：矢量预览（取代像素预览）和轮廓视图（类似 Illustrator 的轮廓模式）
  - **Save SVG**：宽高写成 mm，坐标单位为 pt（与 Illustrator 一致）；每种颜色一个组（Color_01_RRGGBB…，按面积从大到小），每块区域一个独立路径
- 第 3 步：区域清理（按真实尺寸，**默认关闭**，需要时在 Cleanup 中勾选 Clean Up）
  - **Min Area（mm²）**：小于这个面积的区域并入与它共享边界最长的相邻区域（从最小的开始，反复进行）
  - **Min Width（mm）**：比这个更窄的部分（细条、尖刺、细颈）并入周围的颜色
  - **Smooth Edges（mm）**：把轮廓上小于这个尺寸的起伏磨平，形状更简单、更好制作，转成路径时锚点也更少。数值大时尖角会变圆，细线也会被抹掉（细线将在第 5 步单独保留）
  - **Show in Red**：红色 = 太小，橙色 = 太细，紫色 = 边缘被磨平的位置。开启清理时显示被改动的位置，关闭清理时显示有问题的位置
  - **Keep Area**：在图上点击一个小而重要的区域（如眼睛高光），它永远不会被清理；Clear Kept 清除全部
  - 统计：清理前后的区域数、改动比例、最小区域面积
  - 计算在后台线程进行，界面不卡；改参数时只重算受影响的步骤

---

## 在 VS Code 里运行

不需要安装 Node、npm 或任何依赖，和 VSPT 一样是纯 HTML + JavaScript。

1. 用 VS Code 打开这个文件夹（File → Open Folder）。
2. 安装扩展 **Live Server**（作者 Ritwick Dey）。
3. 右键 `index.html` → **Open with Live Server**。
4. 修改代码并保存，浏览器会自动刷新。

> 也可以直接双击 `dist/EVT.html` 打开，它是打包好的单文件版本。

## 部署到 GitHub Pages（和 VSPT 一样）

1. 在 GitHub 新建仓库，把这个文件夹里的所有文件上传（或用 VS Code 左侧的“源代码管理”提交并推送）。
2. 仓库页面 → **Settings → Pages**：
   - Source：**Deploy from a branch**
   - Branch：**main**，文件夹：**/ (root)**
   - 点 **Save**
3. 一两分钟后访问 `https://<你的用户名>.github.io/<仓库名>/`

以后每次推送到 `main`，网页会自动更新。

## 给同事离线使用：单文件版

`dist/EVT.html` 把所有 CSS 和 JS 合并成了一个文件，双击就能在浏览器里打开，不需要网络。
打包时也会同时更新根目录的 `EVT.html`。

改完代码后重新生成单文件版（需要电脑上装有 Node.js；如果没有，可以跳过这一步，网页版不受影响）：

```
node tools/build.js
```

## 文件结构

```
index.html          页面结构（布局沿用 VSPT）
style.css           与 VSPT 完全相同的样式文件，便于统一管理
ui.css              EVT 新增的样式（替代 VSPT 中通过 CDN 加载的 Tailwind，使工具可以离线使用）
js/icons.js         内嵌的 SVG 图标（替代在线加载的 Material Symbols 字体）
js/image-info.js    从 PNG / JPG 文件中读取分辨率（ppi）
js/viewport.js      画布平移和缩放（沿用 VSPT 的交互）
js/pipeline/        图像处理算法（在后台线程中运行）
  color.js          分色：缩放、Lab 色彩空间、平滑、直方图、k-means、合并、明暗分层
  cleanup.js        区域清理：连通区域、合并过小区域、去除过细部分、保留区域
  vectorize.js      转矢量：边界图、共享边界链、去锯齿、简化、平滑曲线、按区域拼接路径
js/worker.js        后台线程：分步骤缓存；单文件版和网页版都能用
js/colors-ui.js     Colors 和 Cleanup 面板：直方图、调色板、分色预览、红色标记
js/vector-ui.js     Vector 面板：矢量预览、轮廓视图、统计、SVG 导出
js/app.js           界面逻辑：图片导入、尺寸、参考图、保存/载入
tools/build.js      生成单文件版 dist/EVT.html
docs/analysis.md    需求与方案分析
samples/            测试图片
```

## 尺寸约定

- 默认从图片文件读取分辨率（Illustrator 导出时写入的 ppi）；读不到时按 **72 ppi**，与 VSPT 相同。
- 画布 100% 缩放 = 72 ppi 下的真实大小（1 pt = 1 屏幕像素），与 VSPT 和 Illustrator 一致。
- 建议在 Illustrator 导出时选 **300 ppi**：真实尺寸不变，边缘更精确。
- 之后导出的 SVG 使用 pt 坐标，并把宽高写成 mm，保证在 Illustrator 中尺寸正确。
