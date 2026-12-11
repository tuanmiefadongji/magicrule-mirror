// Surge-compatible version of VenenoSix24/Ivy-Script Coolapk_Redirect.js
// Original used a top-level `return;` (valid in Loon, SyntaxError in Surge).
let url = $request.url;
let match = url.indexOf("coolapk.com/link") !== -1 ? url.match(/url=([^&]+)/) : null;
if (match) {
  $done({
    response: {
      status: 302,
      headers: {
        "Location": decodeURIComponent(match[1]),
        "Cache-Control": "no-cache"
      }
    }
  });
} else {
  $done({});
}
