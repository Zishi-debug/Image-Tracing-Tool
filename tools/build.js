// tools/build.js
// Builds dist/EVT.html: one self-contained file (CSS and JS inlined) that works offline,
// e.g. sent to a colleague or opened by double-clicking.
//
// Usage (from the project folder):  node tools/build.js
// No npm packages needed.

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const outDir = path.join(root, "dist");
const outFile = path.join(outDir, "EVT.html");

let html = fs.readFileSync(path.join(root, "index.html"), "utf8");

// <link href="x.css" rel="stylesheet"> (local files only) -> <style>
html = html.replace(/<link\s+[^>]*href="(?!https?:)([^"]+\.css)"[^>]*>/g, (tag, href) => {
  const css = fs.readFileSync(path.join(root, href), "utf8");
  return `<style>\n/* ${href} */\n${css}\n</style>`;
});

// <script src="x.js"></script> (local files only) -> inline <script>
html = html.replace(/<script\s+src="(?!https?:)([^"]+\.js)"><\/script>/g, (tag, src) => {
  const js = fs.readFileSync(path.join(root, src), "utf8").replace(/<\/script/gi, "<\\/script");
  return `<script>\n// ${src}\n${js}\n</script>`;
});

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outFile, html);
console.log(`Built ${path.relative(root, outFile)} (${(html.length / 1024).toFixed(1)} KB)`);

// Keep the copy in the project root up to date as well (handy download link on GitHub)
const rootCopy = path.join(root, "EVT.html");
if (fs.existsSync(rootCopy)) {
  fs.writeFileSync(rootCopy, html);
  console.log("Updated EVT.html in the project root");
}
