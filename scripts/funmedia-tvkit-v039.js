/*
 * FunMedia TVKit (MVP) — Surge http-response script
 *
 * Mounts a personal Emby server as a custom channel (tvs.sbd.funmedia)
 * inside Apple's TV app by rewriting UTS API responses, modeled on
 * NSRingo/TVKit v4.0.0 (Apache-2.0) injection patterns.
 *
 * Runs ALONGSIDE the official TVKit module: this script only touches
 *   - /uts/v3/configurations          (adds FunMedia sub-tab if present)
 *   - /uts/v3/channels                (adds FunMedia brand)
 *   - /uts/v3/search                  (brand + Emby search results)
 *   - /uts/v3/shelves/uts.col.search.TR (same, Top Results shelf)
 *   - /uts/v3/canvases/Channels/tvs.sbd.funmedia  (constructed canvas)
 *   - /uts/v3/movies|shows|episodes/umc.cmc.funmedia<embyId> (detail)
 * Everything else is passed through untouched. Any internal error also
 * passes the original response through, except on our own channel/detail
 * paths where a valid explanatory canvas is returned instead.
 *
 * Arguments (from .sgmodule): EmbyServer, EmbyUsername, EmbyPassword.
 * Credentials are only read from $argument; the Emby access token is
 * cached in $persistentStore. Password/token are never logged.
 */

var TAG = "[FunMediaTVKit]";
var VERSION = "0.3.9";
var CHANNEL_ID = "tvs.sbd.funmedia";
var ITEM_PREFIX = "umc.cmc.funmedia";
var STORE_KEY = "funmedia-tvkit-auth-v1";

function log() {
  var parts = [TAG];
  for (var i = 0; i < arguments.length; i++) parts.push(String(arguments[i]));
  console.log(parts.join(" "));
}

/* ---------------- arguments ---------------- */

function parseArgument() {
  var out = {
    EmbyServer: "https://emby.auto.funmedia.stream",
    EmbyUsername: "",
    EmbyPassword: "",
    EmbyPolicy: "Emby-HK"
  };
  try {
    var raw = typeof $argument === "string" ? $argument : "";
    raw.split("&").forEach(function (pair) {
      var idx = pair.indexOf("=");
      if (idx <= 0) return;
      var key = pair.slice(0, idx).trim();
      var val = pair.slice(idx + 1);
      try { val = decodeURIComponent(val); } catch (e) { /* keep raw */ }
      if (val.length >= 2 && val.charAt(0) === '"' && val.charAt(val.length - 1) === '"') {
        val = val.slice(1, -1);
      }
      if (key in out) out[key] = val;
    });
  } catch (e) { log("argument parse failed:", e && e.message); }
  out.EmbyServer = String(out.EmbyServer || "").replace(/\/+$/, "");
  return out;
}

var ARGS = parseArgument();

/* ---------------- http helpers ---------------- */

function httpRequest(options) {
  return new Promise(function (resolve, reject) {
    if (ARGS.EmbyPolicy && !options.policy) options.policy = ARGS.EmbyPolicy;
    var method = (options.method || "GET").toLowerCase();
    var fn = $httpClient[method];
    if (!fn) { reject(new Error("no $httpClient." + method)); return; }
    fn.call($httpClient, options, function (error, response, data) {
      if (error) { reject(new Error(String(error))); return; }
      resolve({ status: response && response.status, headers: (response && response.headers) || {}, body: data || "" });
    });
  });
}

function httpJSON(options) {
  return httpRequest(options).then(function (res) {
    var json = null;
    try { json = JSON.parse(res.body); } catch (e) { /* non-JSON */ }
    return { status: res.status, json: json, body: res.body };
  });
}

/* ---------------- Emby auth ---------------- */

var authCache = null; // {token, userId}

function loadStoredAuth() {
  try {
    var raw = $persistentStore.read(STORE_KEY);
    if (!raw) return null;
    var parsed = JSON.parse(raw);
    if (parsed && parsed.token && parsed.userId && parsed.server === ARGS.EmbyServer && parsed.username === ARGS.EmbyUsername) {
      return { token: parsed.token, userId: parsed.userId };
    }
  } catch (e) { /* ignore */ }
  return null;
}

function storeAuth(auth) {
  try {
    $persistentStore.write(JSON.stringify({
      token: auth.token, userId: auth.userId,
      server: ARGS.EmbyServer, username: ARGS.EmbyUsername
    }), STORE_KEY);
  } catch (e) { /* ignore */ }
}

function clearAuth() {
  authCache = null;
  try { $persistentStore.write("", STORE_KEY); } catch (e) { /* ignore */ }
}

function login() {
  if (!ARGS.EmbyUsername) {
    return Promise.reject(new Error("EmbyUsername not set in module arguments"));
  }
  log("logging in to Emby as", ARGS.EmbyUsername);
  return httpJSON({
    method: "POST",
    url: ARGS.EmbyServer + "/Users/AuthenticateByName",
    headers: {
      "Content-Type": "application/json",
      "X-Emby-Authorization": 'MediaBrowser Client="Apple TV", Device="iPhone", DeviceId="funmedia-tvkit", Version="1.0.0"'
    },
    body: JSON.stringify({ Username: ARGS.EmbyUsername, Pw: ARGS.EmbyPassword }),
    timeout: 15
  }).then(function (res) {
    if (res.status !== 200 || !res.json || !res.json.AccessToken || !res.json.User) {
      throw new Error("Emby login failed, HTTP " + res.status);
    }
    authCache = { token: res.json.AccessToken, userId: res.json.User.Id };
    storeAuth(authCache);
    log("Emby login ok");
    return authCache;
  });
}

function ensureAuth() {
  if (authCache) return Promise.resolve(authCache);
  var stored = loadStoredAuth();
  if (stored) { authCache = stored; return Promise.resolve(authCache); }
  return login();
}

/* GET an Emby API path; re-login once on 401. */
function embyGet(path) {
  function attempt(auth) {
    return httpJSON({
      url: ARGS.EmbyServer + path,
      headers: { "X-Emby-Token": auth.token, "Accept": "application/json" },
      timeout: 15
    });
  }
  return ensureAuth().then(attempt).then(function (res) {
    if (res.status === 401) {
      log("Emby token rejected (401), re-login");
      clearAuth();
      return login().then(attempt);
    }
    return res;
  }).then(function (res) {
    if (res.status !== 200 || !res.json) {
      throw new Error("Emby GET " + path.split("?")[0] + " failed, HTTP " + res.status);
    }
    return res.json;
  });
}

/* ---------------- UTS building blocks ---------------- */

var ICON_URL = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAASABIAAD/4QC8RXhpZgAATU0AKgAAAAgABQESAAMAAAABAAEAAAEaAAUAAAABAAAASgEbAAUAAAABAAAAUgEoAAMAAAABAAIAAIdpAAQAAAABAAAAWgAAAAAAAABIAAAAAQAAAEgAAAABAAeQAAAHAAAABDAyMjGRAQAHAAAABAECAwCgAAAHAAAABDAxMDCgAQADAAAAAQABAACgAgAEAAAAAQAAAoCgAwAEAAAAAQAAAoCkBgADAAAAAQAAAAAAAAAA/8AAEQgCgAKAAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAQEBAQEBAgEBAgMCAgIDBAMDAwMEBgQEBAQEBgcGBgYGBgYHBwcHBwcHBwgICAgICAkJCQkJCwsLCwsLCwsLC//bAEMBAgICAwMDBQMDBQsIBggLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLC//dAAQAKP/aAAwDAQACEQMRAD8A/v4ooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA/9D+/iiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD/0f7+KKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/S/v4ooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA/9P+/iiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD/1P7+KKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAjGGIJPIqNwPLqKSVIz8xxxmsbVdYt9L0+XULuQRRQLvdjjotc1avClCU6jskm38ld/ch8t/dXU8s+JfxGsfBSpZ2iC4v5QxSM8BB03Me3p71823HxW+I8twbgamUH9xUj2fky7v/AB6uK8Sa/ceKNbuNbvid8rEqCfup0Ax9Koq2PlJr+CuPPFnOc1zOo8vxU6WGi/3ag5Quuk5299t+btaytY/T8r4foUaC9tBSm97q59Z/DP4qyeI70aF4kVIrpuYZE+VZT1Ix2bvjofwr6MiAbIA6dK/MCOZorlbuFzFJbnerDjDjlTX6CfD3xJF4o8N2+s8K8qgSJnO1+hH55/MV+9eCPiRiM8pTyvNavPiaSupWs5x2d/OOl2t01fU+U4iyiOFmqtJWhLp0T7fNanpVFQqWyOc1NX9Bp3PmgooopgFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQB//V/v4ooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiojNGMc9aAJaKi86PdtzzSNPGh2seaAJqKh8+L1o+0Rev+fyoC6H7crgGoZJPLBGM0v2qDGc1xvibxx4R8IwtdeJtRislI+XzWwW+i9T+ArkxOIpUaftKk1Fd20vxYzo5iCRv4A6d6+N/jf8AEv8AtGR/BOkyiRIXBu3Q5DYP3OPfBb8B61j/ABG/aHuvEKPovgsS2lswKyXT/JM4bsg/gHufm9hXz9DJ8o44r+afFvxNp4jDVMnyed4S0qVFs1/JHve3vS00VldPX6bIcuj7VV63TZfq/wBP8jYXpuPWrYlbP3sVkxycdasxyNX8pVKNm2fpdF8yLowFwOFPX3r1/wCDfjoeFdbbR75x9g1AjluBHJ0H4Hp+VeLOzkbFHFRiJiNjoCo969PhrPsVkeZUczwb9+D26NPdPya37b9Dnx+Ap4nDzo1Ov9X9T9U4ZXKrtHOPWrHbB5xXx58KPjMunqnh7xo+yKP5YLpzn5eyyH/0E/n619bQ31tcQJLC4dXGcrzmv9CuD+M8s4jwMcZgaiv9qF/eg+zXrs0rPoz8ix+XV8HU9lWXo+jNWio/NjxnNM86Nuh/SvsLo4ieimKyklR2p9MAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//W/v4ooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigCMegNMPyDJGaxru6S3jV5B8prl/Evjrwt4M0k6t4qvodOtl6zXLCNMfU1pGDZjVr06cHUqtKK6vRfe7L8Tv0YZw3Oe9LvUksD0r8+/Hf7fvwa8M77Twcl14juF3ANbJ5UG7182UKpX/dDV8f8AjT9vX4y+IHkg8LW9joNsx+VkU3U4/wCBuFQHp0Rq6oZfWlvG3qfnuceK3DeX80XifaTXSmuf/wAmXur72fuErqB0rwnxT+0J8HvBUz2/ibxHYW8sWd0KyiSUFe2xNz59sV+DniL4i+PvGzE+MNavtSB6RzTMI/m6/u12p/47XOWax28flwqqf7g2VbwHLu7n5xj/AB6dR8mX4K3nUl+Nor/2/wBUfspr37efwj02WSHQ7PUNWI6NHCIUb/gUxT+VeS6v+3xr1+2PDHhqG2GfvXVz5hP4RoMf99GvzfhkatiGY4FeXivaRXuaHhT8Vc8xMvdqKC/uwX5u7Psa5/bE+Od8DHFc6faqT96K1yw/7+SH/wBBqvH+1F8crj5X1pR9LWEf+yV8tW8zcbq3bWbjk18fmVbE20mztwXF+aVJc08VJ/8Abz/4B77efGP4q64vl6l4hvipOSsbiEf+QwtYUMjTS/apnaSQ9XdizH/gbfNXn9rM0ZHNdNbzbsc1+RcR0a1ZfvW3bu2//S7n6Pkmc1Kkl7Wbfq2/1O4t5NoC54rYhk2jdXJ2cnFdBDJ8o3V+KZ3gWnLQ/c8hzFTSNyOT5asRyLmstXbHyECrUTYr4LF4dq+h+j4OteKNOOTnvU6SelZsczKR6VMrLuLetePVpNHsw1RacQMhDAkHqK7Hw1498V+FAY9Fu2ji/wCeUo8yI/g3T8MVxIdmAwKmUuBjpWuXZji8vxEcTgqzpVF9uLaf39u90/kc+JwtOtDkqxTXnqfS+i/tJX0cYTXNK8w92gkC/o/+Nd/pXx88EX+2G7M1izHrJH8o57ldwr4tMidjTtoz5i8H19K/U8q8euK8HyQr1oV0v+fkNX848jPnsRwngZr3U4+jf63P070vULTUohd2cyyxSqCroQyn6EVsMMAnqBX52/Dfxrc+EfEMPmsTZXLiOaPsNxADD0IJ/EZr7/tTwEU9+a/rLw58QMPxVl8sTGm6dWDSnB62bV00+sHZ2fk10u/gs3yqpgKvs5O6ez/P7jbooor9GPKCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/9f+/iiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACmlgKUNmq32pf4higTaW4oy/C/w9/rUFycDK/lWZqmr2umQNeXkiQxRAs8jnaqqo5JJ4GPevgD4wf8ABQb4deGHOnfDaA+JdQTehljk8uzQ9MmUr+8+kan6iumhhqteXLSjc8LP+JMsyah9YzOvGnHpd6v/AArVt+i3P0JnuWiTcWGe/TgV8jfFP9t/4J/Dcvp9rqB13UUOGtdNAlKH0eT/AFafi2favxz+KH7RHxg+MMrL4v1dxZMNv2K0zBbbe4IU5kz/ANNCa8ahVY4wkahFHQKMAV9HhuG0tcRP5L/M/n/ifx+qczo5Jhrf36m/yprZ/wCNv/CfcPxG/b9+NXjJpLXwgkPhmyYEZiC3Vzj3kddinH9xG6/er441nWdU8SagdW8RXc+o3ROPNupWnk/N+n/AayKK9mlg6NKNqcLf13PwjOuLM3zao6mYYqU/Jt8i9ErQ+Vvmy2rPkbjn3NW1ZcDms9W3VYX5F3VnUpHiQnZmpDJziSr0M1ZKt84X2q5C+VDV5lalpqdtGtb4Tehk5rYt5vSudhbdkdK0oW5HNeDiqOh7mGrHUQyLkbq3LeTp6VysMm4cGtiGbgV8lj8Nc+ry+u1udhbzcD610VrN0rh7ebaRXSWs3yhc1+e5tglJP3T9HyTHcslqd1ZzdK6K3m425rh7O46V0lrJyOa/HOIMt3dj9y4ZzTRK/wDVjqI23EK3NaEcnPWsOGZVNW1kKndX5ZmWEabP2rK8UnFGyrfLuzzUizbhwaoxthKcrb818tiKDvqfW4aqmjSBYMCDVgSkVmq2flNTrJx615s6aTO9Rui+sik8cfU0/cCOuKziSTjpU0YmK4iQu24KqjksW6D/AOtXOqLlLkgryZlNKKu2a+jaXPrOr2mjWa73uJVUKOwyMn/gIya/UG1BWQR9MV82/B74RXWiW7+I/EOI7+dAqR4z5KE5IJ7s3f06V9LwwOiAFsgV/cvgZwRiMjymeKxseWtiGp26qKTUU10et311SeqPyXijMqeLxKhR1hHr3b3+6y9TRooor9zPmwooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD//0P7+KKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigCv8qYNNEykb8fjUVw7JiRTjAPHrXj/AMUvi94K+DmiP4i8e3iWdsARGDlpZn/uxouWZvYD8quFOU5csFdnPiMVSw9KdatNRhFXbbskj1oXtpEm3eRjgfKa+Gfjl+2z8NvhO0mheG3/AOEg1yPKtaW77Y4W7edNhlX/AGlGX/2RX55/Hj9s/wCIHxYafQPB7y+GvD8oKmKJ/wDS5x/00kH+rVv7kf8AwImvi+3jjhG2MbR6AV9Xl3Dd0qmKl/26v1f6H858beOTg3hOHo3fWq1f/wAFwe786iXdJntPxb+PXxR+N928vjzUWazJ3R2EGY7RPTKf8tD7vu/DpXkKsuNrDio8c+9FfU06MKUbU1ZLtt/XmfzfmOaYvG1niMZWc6kt223919l5JIsbtwoqHe1SK24U7XPMcLljetC/eLdu1Q09WxhawcRQZZVtmamV+npVWpFbotYTgrmhcjPz7s8Yq9CzKtZattqykjJ92uKtC5tSlrobMcjZ9q1IZuBurn45OD61oW8nyjdXkV8OerQqqx0lvNzW1bzLuHTFcrDJ/drYt5PWvnMdhtD6DB10dZbyc+tb1rNwK4+1kXNblvN0ANfFZhg3Z6H22W4qzR21nN81dRa3PzCvP7W45rprW44HNfmGe5emtj9b4ezJxkjuIZlatJZMfMvNcvZzbsVtQybRX45nWXOMmfvXD2Zc0UbCScbs8Yq3HJ8u6spX3fLVpG5C9q+AxlC3MfqWBrJl8yuBgjg96nUsFxVHd8u2pvObHavn61No+hpu6sixFLsXznJIPPAr7U+C3whTQraLxX4ii3X8q7oYXwfIB6H/AH2Hf+Hp614v8AfBy+J/E8niK/QPZ6bgorDh52HA/wCAjn6kV+gEAZI8Dt3r+lvAzw5o1YriHMYX1fsk9tHZ1PN3TUe2r6H5xxdnknJ4Ki7bc3+Xy6klnDLET5meQK0KKK/qxI+BCiiimAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQB//0f7+KKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAKaRqYxE3J9az7h0gJK4wRk0fawY1LsOmTX5cftb/ttt4Zubn4ZfB24WbU1yl7qaASJaNjBiiHRpv7xbKxe78DrwWDq4qoqdJXf5ep85xLxNgMjwbxuPnaOyW8pPpFLdtv5LdnuP7Sf7Y3hX4KB/DWhINX8UFP8Aj0U4S2LY2tcEDKjHKqvzn2HNfiN478d+MfiX4nl8XeOb97++lBG5vlWJM52Rovyxp7D738WTzXHyzSzXEl1dSPPLMzSSSSEuzu3JJJ+YluSxPrTFbovav0TLcnpYNaaz6v8Ay7L8z+M+NvELMeIqzjVfJQT0pp6erateXe+i6JE1FJlaWvStY/P7WJFbotSVXp29qzcTNomopqnIp1Q4iJt606q+7bz0p29qhxXQXLEsK22pkbo1V6kVucdqxnFjLStuFSR52hf7pqqr+lWFf0rCpHQqJcWRVJar0crYDVlq24c1MsmCK86vTTOqlM6KGXitSGauahkXHy9a07eTj5ua8PE4dHr4bEWOqt5q2reRsjmuTt5ORW5DJzXy+NwvU+swGJ2Out5q6KzuNrCuHhm6V0Fnccivgs3wHMmfoeT4/lZ31rcbq3objcK4W1uOa6S3mydyV+P59lm/un7nwzm9up1EMnzVcVt1YcMm5g2a1I3bmvyXM8Jytn7rkuKU4o0I2XaVqxHz8tZqu24VchZt/wA3SvjcTS3PuMHO6P0J/Zx0+Oz+Gtve8B72aeVz6lZCn8lFfRERBANeE/s/Rq3wl0w45Bn/APRz17egVcKvQV/oPwNTjDh7L1BWXsqf/pCb/G5+H5pKX12vz78z/Oxeooor604QooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//S/v4ooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiimsyr1oArOSDuUZPpmq8ly4O0r196bLOkUTMxwARnj3r8uv25/wBrJ/CEc3wb+GV0yazMq/2hdRHDWUbjcEQ9p3H/AHwnzdStdeDwVTFVVRpLV/h5nz3EvEeEyTA1MfjJWitl1k+kV5u3yV29jjf2zP2w7kT3Xwd+Ed4Y2jzDqmpRdVOADBCwGQ/Z5B93oPmyV/KVVWHEcahVUYAAwKaoVQFXovSiv07LcvpYSj7On833Z/D/ABZxVjs/xzxmMfu/YgtoLsvlvPRzfaxYoqHe1G9q7eVJHy8ok1SeZ/n/ACKrq3HzGnBlbipt5EuNibzP8/5FSVXp29qmUVYzlEsKdp5p3mf5/wAiqqtg/Mam3buetRZEOJYoqHe1G4561nyoksK22pqq71qRWyRzxUSiBYVtpqaPcPeq+7dz1p29qwlG40tC4snzDirCturPjZeNxqx5m3oM1zVIamkGaFu2AR71pQye9YccnpV6OTBAUV52Ioto76U0mdJDL3zW1bzcCuRt5NqjnJrYtZiwO3+HrXz+OoWPoMDW1sjroZt2K2Le45C1yNrN50y2seWmc4WNQTIfoi/N/wCO17x4P+AHxq8ZqJtF8O3KxsM+ddFbRCG6f6xlf8lavk8bgJT+GJ99ktHF15qGHozk32Tf5f5nK2txu+QHFdNY3Ve+6J+xX8Z7lEk1CfTbPcOUM0kpH/fMaj9a67/hiv4oW65j1TTpT9JE/wDiq+AzjhnFVU/Z0m/69UftGQZbmlJKVXDyXr/le588W8i5rWjk4G016Nrn7Onxm8Mxma40sXsMZ+/YyiYn/gDbX/8AHWryuRbiwufsOoRyW869YpVKyD8G+avxHifh7E4Zv21Jx9U/z/4J+25BjpQtCpobSsQBn86uQyN696x4W3DLHPtWlbRzy/LAhkbICqp5Z24A/OvyPMMO1K0UfrWW1k4czP0o/Z7dT8JdLC87vO/9GvXu0Z3xg9a83+G3hm48KeC9L8O3IxJaW6rJgj/WNy/6k16Sh2LtHFf37wthKmEyfCYWsrThThFrzUVc/HMdUjVxNSpDZt/myeiiivoTlCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD/0/7+KKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigCBgqFT061Qu/kixv2YBwcZq+Src9TXA/ETxhoXgTwtfeL/ABDcC3sNPiaaeQjO1EGfxPYDuSB3qoptpLcyrVY0oOpN2S1beyt1fkup81/te/tG2/wF8CMulukniLWAYtOhYbwrL96Vxn7if+PMVXvX899xd3d9dzX15LJPcXDvLNLIcvLJIcs7HuWJr0f4x/FXxF8afiHf/EHxBuj+0sUtrduRb26n93GP9rvIf4nJ9q8xr9RyTKo4OiudfvHq/XovTufxJ4j8Z1OIMyk6crYeldU4fPWb85fhBpdyTzGpyncOahor2XqfnbiWKKr0VFmLlRYpyttNVal8xf8AP/6qXK2LlJtzZxUtVd606pcTNxLFOVsVXU7TzT/MX/P/AOqocSHEsKxY0+q9FS4EuNyxU46CqvmL/n/9VPrOzuRyu5aVsU9WLGqqsFFPV1Zd3QVDhbYu9kWVIYn2qWPvVe1hmuLxLO3RpZ5tuyKNTJI27sEXcT+C19U/Dn9jT4+/EXyr0aV/YVkx5m1NhE4X1WEZk/762Vx4mtSpK9VqPrp/wT2Mp4fzHM6ns8Bh5zfkm7fPZfNnzNDKzZ3fw1esY7i8v10uxR7i5k+5DEpklY/7ibm/Sv1z+H3/AATm+HWjNHc/EHUrnXpR96CP/RLb8QjGRv8AgTj6V9w+Cvhh4B+Gtk1n4E0i10uJh832aNY2f6nqfxr53E53QScaab/BH7HkHgZm+IcamZVlQXVL95P009z8Wfin8P8A9jv49eOkjvJtNTRbNusupPsb8Ik3P/31s/CvuHwB+wD8PNGIuviFqN3rsy43Qx/6Jbn14Rt5H+89fouNuVTsM0+Rd5O7kV4NfH1ankvI/Zsj8J8gy605U3Wn3qar/wAA0jb7/U8v8HfCr4d+AU+zeCtHttNCDH7iMKzfVup/E13ttbpCVYDua2AvRcYpTwNq8muXndrH6PRw9KjBU6MFGPZaL7lZEtFFFZm5TkhDEqec9q5TxJ4I8MeLbYWPifT4b+LnCzIGx9D1H4V22BjFMLHdjOK5a+Fp1YuNSKafdJ/mmNOx8l6t+yp8Ormcz6fcX1imeI45VkXr28wMwHtmuz8CfATwR4JvBqkZmv7tc+XNdMC0fb5QoVR6Z25r3/kJwKQFsZ9K+apcDZHSxKxlPBU1UTuny7Pva9vw06Ha8yxbp+ydWXJ2uT0UUV9ecIUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFAH//U/v4ooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAMq4mIJJH3a/Gb/go98dm1jXLP4EaDcEwWGy91UowIaRxut4Tj0H75l90r9SPjN8TNM+Enw81j4ha2A9vpUDTeVnDSvjEca+7uQv41/L5ruv6v4n1y98TeIJPOv9Rne5uZP70khy2PZeAo/uqK+s4Ty72td4me0dv8X/AAF+Nj8Q8aOKngsBDKcO/wB5Xvfypp6/+BPT0Uil5rMM0b2qHzP8/wCRR5n+f8iv0blZ/KUY6E/mP603zD61AzZptSS4lre1G9qh8z/P+RR5n+f8ilyoOVk29qlytVlbcKdU2ZnKNyxTt7VArYHSl8z/AD/kUg5WWFdifmNPytQUVLiYyjdlre1G9qh8z/P+RR5n+f8AIrOyQcvkXKcsnO0mreiaNrXiLWLfw94dtZL+/u22w29upZ5D7D+7/eLbVX+I1+pfwG/4J3QSfZ9f+PVwHZtxGj2jny19ppl5kP8AsptX3cV5+Y4/D4SN6r16Lr9x9TwxwRmuf1fZ5fSulvN6Qj6z11t9hJvq7H5yeAvht4/+KWpnR/h1pc2qTKfnePCwxt6SSttRf90tu4+7X6P/AAy/4JtzJHBqHxe1ti5OWsdMGxB7PcOA5/4AE+tfqn4c8GaD4Q0mHQvDVrDp9nbrtigt4wkaj2Aro3gAHycEV8VjOI8RVdqPur8fvP6V4a8E8mwKVXMl9Yqed1BekU9fn9x5J8N/gd8KvhTbAeBNEt9Nd875UBaV/wDedyXb8TXrK20BUYXGOlWtoVeDmkYAcgc+leDKbm7zd2fsOGwdDDUlRw9NRguiSS+5IQW8QA2DGOmKcYUYbXGRU1FR1udNkFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQB/9X+/iiiigAooooAKKKKACiiigAooooAKKKKACiiigBu9aY00ajJNKU9Kw7q+jjTczCMDJLHsqjOaCZy5Vc/H/8A4KefFjztU0f4LaXJlIgNV1Db6crbof8AgW+TH+ytfk7vWvRvjJ8Qp/it8V/EHxFkcvHqV4/2bPa1h/dQj2HlqG/GvMiwWv2HJsC8Ng6dLru/V7/5fI/hnjfO5ZtneKxjl7l7Q62grpel7OfzRJuO7OeKfvWqvmNR5jV6sUfISTvoWt60b1qsrFjT6VmHKybetG9ahop8uhmS+YnrT/M96r0VHKh8rLSt05qTetVFbGFqWpcSOVFjd8vtUiyLjk1U5/vGlVsVPKieQub1JCryTXrPwW+Cnjn47+LR4W8DwBljKPd3jg+RaRt0Zssu9m52xjlvZeam+AnwR8X/AB/8cR+EfDv+jW0IWS/vWG6O1h9cfdeR+kafxH5j8oNf0UfCj4T+Dvg74NtfBvgm38i1gyXZ/mlmkY/NJK/8Tt/E39AK+bzvPYYNexo/xPy7P59D9W8OvDKpns/rmMvDCRe60c31S8uje3buuC+Av7NHgL4C6M+n+GbbztQnVPtepXGGuJyM4yeiqP4UTCj0719IxW6pKJMAZYnH4VZSNhw1PYEQlm5r84qVZ1ZudR3bP65y/LsNgcPDC4SmoU47JaJf11erfVluiiisz0AooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA/9b+/iiiigAooooAKKKKACiiigAooooAKKKKACiiigCPIkXIr5E/bX8eQfDr9m3xLq0D7bu7gGn2pB5E12whUj3UMW/CvrkYDV+P3/BUvxjJbaB4S+H8MmDeXVxqEwHdbZBGv/Ad8ufwFejk+FWIx1Gm9r/lr+h8pxxmbwGRYvER+LkaXrL3V+Z+OS+XDGkcYwgChRjoq8CnZ9jULMGAVj931pMrX7VZH8OuN3cnz7GjPsagytGVp8qFyInz7GjcM4qDK0ZWjlQpQRZoqEzY+9zR5rMM1PKTZE1OVtpqvvanKxJqZRIlTuWt606q/wB0+9O3tRyByFvcuMV13gPwP4m+JXjHTvAvg2AT6lqUuyLcfljCjLyvj5giDlj+C8kVxXmRonmyHCryx6YXvX7sfsDfs5t8O/Ap+Jfiy22a94kjVlR1+e1suscXsZP9ZJ9VH8NeLneZrA4f2n23ovU+x4G4QqcQZlDDaqlHWo+0ey7Oey+bWx9V/AT4HeF/gD4FtvBPhYmUr+8urlxiW5nb70j/AFxgD+FQAOle+xxKq9NpHpTVVcYU5/ClZ9nLdPWvyOdWVWbqTd29W+9z+2cJhKWFoww+Hio04qyS0SSLdFFFSdQUUUUAFFFFAFfhf4sY6cUqEDCqetRyOApcnivz8/aq/b6+Gv7PFzL4N0wf8JD4pCqx063fYtuG6NcS7WWNf9nDSN/Cnet6GGq16ip0o3bO3LcsxeYYiOFwVNzqPovzfZLq2ffL3EcajI/Kojf24iJLDH4V/Ll4/wD+Cgf7VvxHZ4Jdf/sC0f7ttpEKQbR6ee6yTH/gLL9K8bi/aJ/aCtZRcReO/EKvnORqEh/Q/wDxNe4uGsTyXnNI/VsN4IZ3UpqdTEUot9OZu3zUbP1V0f18WmSmU5x9Ktfx5Jziv5mvhn/wUq/ae8B3sS+JL218V2AOHt76GOCY+yz26Lg+7o9fsB+zn+3Z8Iv2g2t9Atp20HxE65Ok3+BK+OS0MgGyYf7nPqorz8XlGJoLnmrruj5TiPw6zvJoOtXo89Jbzh7yXr9perVvM+7qKylvGZ1XcoGOea1a8w+GTuFFFFAwooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//X/v4ooooAKKKKACiiigAooooAKKKKACiiigAooooAhZR90c1/O7/wUg8UNrP7SjaErHZo2lWkJXPAe4LSuQP90oPwr+iB3wpNfyvftVeIT4m/aU8camOAuqvbDPXFrHHB/wChITX1vBdHmxzm/sx/Npflc/HvGrF+zyOnRX26i/8AJU5/oeEN83Wiq+/3o8z3r9Usz+WnSLFFV/M96PM96pREoFiiq/me9O8xsdM++aXKx+zJqFZlOM8elQ72qTetRyomULE3mf5/yKFZieuKh3rSeYnrRoZyptlxePvc1J5i9+Kpb/enbtpyencnoKgOQ+tv2OPgpF8dPjXY6Tq0edG0hRqOoHbw4jb91CfaWQfN/sIy1/SbBZLBhFbDEelfA/8AwTn+FsfgL4FWniy8h2X/AItc6lISORBjZAP+/YD4/vOa/QoBCTkcjvX5DxJmCxONnGLvCHur5bv7z+xPC7hmOVZJTlJfvK37yXzXur5J/iyzRRRXgn6QFFFFABRRRQAVDKwXHT8TU1Z16yqyMwJpSEz88P8AgoD+15P+zz8Pk8N+C5EHivxDvismPzC1ij2mW5ZMfNsDAIO7sPQ1/M9Nc3F1PLeXkkk89w5lmlmcvLJJJy7MT1djzk19Kftr/Faf4vftO+LPEUrkWul3R0azTssFgTGcDtvm8xvx+lfLyyuvyqM1+qZFlccPhE/tyWv+R/Xvhrw3SyjKqdSS/f1UpyfXXVL0Sa089bmlGzH5VNTKzbhuOazVlcnpirUcjbtzfhXdOlqfpMZpmh5nzhcfeqYgORkkbWDIykqVKnIYEfMCv8JHzLVFZtzdPu1Y3bj8prknSRrfmfLL+v6/pH6c/s4/8FLfiF8MvI8MfHATeJ9DQKiXy4Oo24/2x/y8D34k46tX7t/DX4weA/jB4Yh8Z/DjUYdW0yY7RNAxJVx1V0I3xuv8SOoIr+PRWTbtr0L4afE/4gfB7xRH4v8AhnqsukX44do/milX+7NG3ySj2PK9iK+ex+SU6rc6Puv8D8f4u8IMDmPNicptQq9v+Xc/VL+G/ON4P+RH9hzXSoAAvA6VaRvMXOOK/Jn9nP8A4KU+CfiCbfwt8aNnhjWnKIt2CTp907HACuRmFj/ck4/uua/VK1vrOVTLFMGVlUqQOMdq+Tr4apQly1FY/mfOMizDKcR9WzGi6cul1o13T2a9Ne6Rv0UxXVulPrmPNCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/Q/v4ooooAKKKKACiiigAooooAKKKKACiiigAoopD0NAEJAPFfyAeOdVm1nx74g1uZt8t5qt7K5zn708hr+vC9uo7O2muZOAils+m0Zr+Na3umubZLqYkvKPMY56tJ85/nX6BwDTXPiKnbkX4tn4H44Vvdy+l51H93IvybNHe1NqrvXGc0Kyt3xX6RyH8/eya0LVG7dz1qrvWk8xf8/wD6qLeRXIW923npQr+lU/Mb+HrR5n97rS5GTyM0PMajzGqh5i/5/wD1U9W/ipcouQueaq8vUlU/M/vUvmL/AJ//AFVPIS4F3cyjFb3hbw5P418V6V4OtgfN1a9trJSBnH2iUIT77ULH8K5TzF/z/wDqr6n/AGJdJh1/9q3wXp96A8cd1cXHH9+3tZWT9QK4sxqexwtarHon+R6WR4BYzMMPhJfDOcF97R/THoGi2Wg6bbaRp6iK2s40ghjHQJGuxR/3yBXT7vl3VTgAiwo6Ver8H5r6n91wikrJWCiiimWFFFFABRRRQBGBnA+tZOsXaadaPeSEBY1LnP8As81sdW+lcl42b/imb0+ttP8A+gGnGKbSZUFeSR/EpdalLrF7c6tcSGWW8nmuHc9XaaUyE/8AAic/jR5ozmue0eT/AIlttg8eUn8q1Vk4+Y5+lfvnsVGCSR/dmG5YwhBbJL8lb8EaUbNnrUwdgd2aoefKv3sVKjNnqK5alE66UzYjk3DC1IsnPzdKy1lbIq4rEnBrgqUTqhPqakbbV+WpI2bPWs+Nv4e9XC+35q5nSOhO+xd2eahik5Vhgg8g/hX17+zp+2n8X/2dpodHspzrvhpWw+k3kpBjTPP2adtzRf7KHMfsOtfHqyswHPFWI5FzXBicNGpHkqRujzs2ybBZnh54THUVOD6PvtdNap26pp/LQ/qu/Z6/at+E/wC0dpmfAt8V1O3jD3Ol3JEd5b84+dM/MP8AbQsh9e1fVWd+UYYFfxbWGoX2l6lBq2j3MtneWz7obiByk0R9VYbSK/V79nT/AIKdaroP2fwn+0dA1/b8Imt2aZljVehuIFX5tv8AFJD/ALxTvXymNyKUPew+q7df+Cfzjxh4NYvAt4jJm61Pfk/5eJeXSaXlaX91n70g7JBGvJp+5hxJ/wDqrzbwn448M+P9At/FngrULfVNLuE3w3NvIJI5R7MK9Dh+aMMxz6H1rwpxs7M/E5QlGTjJNNd/6+9PVF2iiiswCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD//0f7+KKKKACiiigAooooAKKKKACiiigAooooAKZJ9w0+mSfcNAHl3xYv20v4e67qucfZ9PupM/wC7Ex/pX8g9l8unWyntDF/6CK/rU/aElEXwN8YyrwU0W/P5QPX8kdpJ/oUHH/LNP/QRX6X4ewvDEW7w/U/n7xr1xGBX92p+LiaWRnfx+dNk7VX8z/P+RTfMz0r9I5Gfh3IWN7Ub2qHzP8/5FHmf5/yKmzFyE29qkVsj5jVNm4wOKkVl25Y81HIPkLOVp3mH1qgzbqdvXHByaORC5C95n0pPMPrVLzP8/wCRUlPlvsLkLiurDFe4fs1/Eaw+Evx88KfEDVCFs7K98u5Zvuxw3SvAz/8AAQ+f90E9q8F81VG3vTd25SrAMD1BHBrlxWFVelOhPaSt950YHEVMJiaeKpfHCaa9U7676H9k1pc+e0YifzF5JIHBBHUGtr5j7mv5vf2cP+CgnxF+CGlW/g7xPZDxTolmuy2RpjDd20eOEjlZWWRF6Kj4Zem/aAB+hvhv/gqZ+z1q8K/8JBZazorlfmEtobhc+gMBkJ+u2vxrG8KZlh5tKi5LvHW69L3P6tybxKyLG0YyniFTnbVS0t89Yv1ufpwAG9qYdy9q+N9C/wCCgH7JfiFkhh8Z2lrK5xsvUltCPr5qKo/E19M+G/HPhjxnp8eseEb631Kzl+7PbSrNEfoyEivGxGFr4d2rU3H1TX6H1+DzXBYv/dq8J/4ZJ/kzt6KjWTJwRjjNSVgegFFFFAEf/LOuQ8df8i1f/wDXtN/6Aa6//lnXIeN/+Rfvv+vWb/0A1VP4kXH416n8NGkyf8Sq23D/AJZJ/KtaNl9MCsHS5N2l23YeUnP4VqJOqjg5r+j6uHR/cNObsjT8xPWrKyNtrHVs1c85sbs/hmuKtROqEjVRsqGzk1PG/wAwFZMcnAZTjNWo22sGY5rhnR0OlVOhqK37wc8VciZduT1rJjkVjjpVhWYnrXFVpO51QqO2prKy8cVaRl9MVkpI2euKsLIGwua5J0jdO2pqLJ82VBzVxW4+bjPUGspWKgDOKsxyDHJzXHOkjoUk42Z7V8I/jj8UfgLrreIPhXqbWTzMGuLWQebaXA7+bEx27tv8Yw/vX7pfs1f8FEfhl8YjbeFPHRXwx4jl+UW9w+bW5kYnAt5tqgn/AGHw/wBetfzmhlkGKWWOKQGGUBkIwVPevIxmV0sRrLR91/Wp8Hxd4dZXnsZVJw9nX6VIpJ/PpNeqT7M/tAkv1EBwdrdhwatpKzIHbJJr+ZP9nj9un4r/AAMa30HXWk8U+Go8/wCh3EmLuIHp5M77sgH/AJZyZHoy1+8PwG/aS+Fn7QOiDVPhzqaXEsQUXNjKDHc2xIPEiNyOe43KexNfKYrLquH31j3P5c4r4BzbIZuWJp81HpUjfl9GteV+vpdn03RVP7V8hbb933q5XnnxwUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQB//S/v4ooooAKKKKACiiigAooooAKKKKACiiigApkn3DT6jkwENAHzz+09dR237O/ji7bomg6iSfpCwr+S+NlWGONegQD9K/qv8A2x5jbfsqfEKaPkjQL7r/ALUf/wBev5SpG/ele1fqfh1T/wBnry84/kfz34x3eNwkf7r/APSkWctSbtvfFRZX0pGbdzjFfo9mfjvspMm8znrQz92NU2bqtCsqjk1Kh3F7KRc83d7UzzE9agDK3FOosinSLG7d3zRuZfm61Crbad5jVPKS6RNvl/u1N5nvVPzGo8xqORkyg0Wt605X9Ko+cA21utWFbbSnTSJlFFhT831qbzPl2549KoiZe9O8zd92o9ncnk7Fvzj93ccema7T4ffETxt8KddTxP8ADXVJ9GvUYEtbNtSXb/DLH9yRPZ1b2xXCU4NtHPSs62HjVh7OpG8H0t/w5tRnUo1I1aM3FrqnZ/erP+tdD+kz9i/9sfSv2idHn8PeJkj07xZpkYe5tY8+XcQ52/aIM87MkKynlDjqCrH7uS6illMK5/I1/ID8MfiZrHwi8f6V8TtAZjcaLcC4kQHb50HSeE9iHjLDB/iw3av64/DWq2Ovabba1pkxltbqNJoiR/BKoZf0Ir8Z4qyWOX4lOn/Dnt5Nbr8rH9QeHPFdXN8E6WJd69O131ae0mvOzT89Tr6KKK+XP0cj/wCWlcf43/5Fy8/69p//AEA12H/LSuP8b/8AItXv/XrP/wCgGnD4kXT+JH8KOkyNJptsq/8APJP5VqKzKPmGD9a53SZtul23P/LJP5VpLMzV/UsqLsf2pRnZI2lY5yTVpWyPU1ixttbLE1cjm61xVaLO5VbmpHMzfdA4q1HJyN1Y6yLwauRz/pXBUonRCaZrLJhsL0qzHIyoOeayN27G2rSs3CnpXDUonVCfRmsjs33QKtRllHQVjiWNRs71ZjbePlJriq0mbwmmbMUjfxVcVm/hArDVsYq0s3HzEj6Vwzo9zqjK6NqNtp9Kl8xt23GazFZianVgorknSNlNbGmpbI3CtrQdd1rwrrsPijwvez6ZqlqcxXdrIUmT23DqG/iDZVv4ga5mNu+TVjdu+90rllS0aZNWlCrBwqRuno00tV2fdH7Hfs8f8FP7m3WHwt+0jCQAQF1yziJQL6z26BmB/vNGCP8AYFfs14Z8c+EvG2hW/ibwlqMGo2F0u6K4t3EkbjPYj07+nev43hIoA3H7pz0r2X4IfHj4kfs8+Izr3w1vPKhmcPdafMS9pc/7yj7j4+7Inzrxuz0rwMbkkJ3nQ0l26f8AAPxHjDwZwuIi8Xkn7up/z7fwP0/59/jH/Cf1wJNCijJJ9OCKkhlhkj8yE7hXyx+zT+0z4H/aO8HSeI/DJa0vrZlS/wBNmwZbSRs7VZgNrhlG5GXgj6ED6itwXZv4hgV8vUpShJwmrNH8z4zC18LXnhsTBxqRdmnuvz33TvZo06KKKyMQooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//T/v4ooooAKKKKACiiigAooooAKKKKACiiigApkn3DT6ZJ9w0Az5S/bW+T9kz4iSemhXX/AKDX8pdwwWRo++a/qv8A23Dt/ZK+Iq9v7BvP/Qa/lIlZjIzN1y1frXhvD/ZK/wDjX5H8/eLqvmGH/wCvb/8ASh3nN07UnmL/AJ//AFVWZ2B+U03e1fo/s0fk6gW/MX/P/wCqjzF/z/8Aqqpvak8w+tPkQ+Qt+YtL5i/5/wD1VS3Kv3qPMXHynApezQeyL+VpPM2n5etUMrTvMPrSlBC9kXfMz1o3rVXzP8/5FGUX7tR7O4nSLysu3kc07zGqirbql8x/WlyWJ9kW1bdRmQ/dPFV1bpzT/MPrSaJcEW/M/vU7etUVk29QTTvMYj0qeQiMDUjZZWEbEYPBHrX9UX7Fuoy6p+yv8PrybLM2hWalmOSfLTbk/lX8pM101rbvMqmQqpIVepZRwB/vHFf16/s8eDLj4cfBPwj4Avhi40nSLO1m4x+8jiG79c1+ceIk4rD0Ifa5m/lZL9T9h8HqEljsVUWygk/VyuvyZ7jRRRX5af0AFcP47/5Fe+/69p//AEW1dxXF+N/+Ravf+vWf/wBANOHxIun8SP4NdFYf2XaqR/yxT+VbSsv3a5vSZF/su24z+5T+Va0bcblGK/rmrTTR/Zaq6I1N0jEbiOKt+Yv+f/1VjNIzMPrVxWCj5TxXFUonXCdjUWRWzyKsRsFPNY6MvpirUbbThq4KlFHbCo2a6urdKtwsqptrFVufl61fXd36VwVKJ0KbNVJATtqwpb+GsuObYKmW5Y444rgqUjeM2bEUnA2nmrEbSZ3MRWV5mPmU81b+8A3WuKdOx0xm/iNZZOflqZW43VmxzKvvVhZm/D0rhnSOmEjUVm2jmpo5dv3qz45Mj5eKkWTg885rknSNoyvqbEcikVJGzfezWarDI57VPHJtPBrmdIuMj1/4LfGbxN8AfiVp/wAUPDO5zYuqXdsOFurRjiSI/wDAeY2/hcA+uf6y/AXinQvHfhmx8aeG5hcWGqW8dzbyr0aOQZX9DX8bgZvvV/RJ/wAEsvHE3ib9nGTwteP5reHNTuLOIFslYJP38S/RRJtH+7XzXEGCXIq63Wnyd/1R+BeOPD1J4ajnNNfvItU5vunH3b+ad1fs7dD9OqKKK+TP5sCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD/9T+/iiiigAooooAKKKKACiiigAooooAKKKKACopjiMmpaim/wBUaT2A+Tf2322/skfERv7uhXX8q/lEuJP3jcfxGv6tP25M/wDDIXxFx/0Abv8AlX8n8k26Vt395q/YvDWN8HX/AMa/I/A/Fj/kYYb/AK9v/wBLHeZ/n/Io8z/P+RVNpirZXGKFlZvav0f2Z+VxpvctmTjpSb2qrubr2+tHme9P2bNPZEzNtHzHijcrDd2quzKw+bmm79o2r0pcmpSgr6lzdu560Zx3xVVZPwpfMHrRKIpQ10LavkYPNO8z/P8AkVTVt33TT061PIyJQLq/N0pyttqr5mO9G7d3zSlDQnkLnmf5/wAinK24VTVm3bccVNu298VHs7kOkXPM/wA/5FHmf5/yKz2uEjjMsjhVUZJJwAvv6V9pfsy/sRfFz9o2+tdalgm0Dwox3y6rcJhpkz0tYn+aQt/z0P7pf9rofPx+YYfBUnVxE1Fef9Xfot9vM7MDlGJx1VUMLTcpvt+beyXe/TbWxvfsF/s9X3x2+Mlrrmp25k8M+Fp473UHYYjkuV+e3t/cswEkg/hRQG+8K/pxtvvB157k/hXmnwm+EPgv4MeDLT4f+A7BLDTrFMIM73kdjl5JHPzPI7cs7csa9TRGUBV4PrX4NxDnMszxbrWtBaRT7d3bS7/DY/pvg/huGS4FUG71G7zfS9rWXWy6fN9TTooorxj6wK4jx223wvff9etx/wCizXb1xHjsD/hFr9m6C0uP/QDTh8SLp/Ej+B7SZm/su27fuU/lWxHIyD71c/o7L/Zdquf+WSfyrW3N/BX9lyp+7G5/YEKuiNTzlqwrYYVlxycCrSyc8HmuGpSOuEuU1PM+YNirXmKw681jrNzVpZF3DmuGrS0O2D7GpGwU5NXEk981mx5YVMrOD8gFcE6R102ayyfL0qxHJ8u3HSslJG2//XqwsnzL2FcNWkzWDNaNm4q15jdqy/ObOMVajJYiuCdI64TNZXUn5TUyycbc81lxttAdj3q5vWuCpSOinKyNCORl+XOKtKwzkdqzFkC9s/WrQbcN1cc6R0Rk2aKsQPSplk59Kz42PrVncNu6uWcC0y2zNgqp4r93f+CPttdJ8PfG1/ICIptYhVc+qWybh+or8GjJGsMjzHCRglyfTv8AWv6iP+Ce/wAJ7r4Tfs16LZa9bm31XVy+rXyNwUkumLKh90j2L+FfN8RTjDC2/ma/C5+Q+NWYUqWRRwzl71WpGy9Pef3Ll+c7H3dRRRXwh/KgUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAf/V/v4ooooAKKKKACiiigAooooAKKKKACiiigAqOX/Vt9Kkpkn3DSewHyD+3OGH7IXxEK9f7AvP/QRX8nVw2yR9v95q/rF/bu+X9kD4kN2/sC6/lX8l1w37xj/tNX7N4Zf7niP8a/8AST8I8U4Xx9D/AK9v/wBKHM38VQ72qLzF/wA//qpc+xr9N5Ln5oqehJux94nFAk/u8/Wq7TLgrg1HvWq9m+4+XyL3mNR5jVT82X+8P8/jTfM3H5utHs33L9kXGkX+Kk3ZO4VVytJvWn7Ndw9mXN7VNJJxWfUvmL/n/wDVWbj2JcC7HIuAvepGXdVDdxupVZs4XndU8hPsl1NHlR8vJHavqP8AZ5/ZD+Nv7STpqHg6xWx0IttfWL/KW529fKUfPcEf7Hybv46+lf2Cv2Fx8b5bf4u/Fu3YeEkdvsFg4I/tN16vJjn7OpBGP+WrZ/g+/wD0T6XpdtpWnxaXZRJDbwIscUcY2oiKMBVUcAADoK/MuLOOI4So8HgEpTW8ntF/rJed0n0Z+kcJeHzxsFi8wvGm9kt5L16Q9LN90fAXwF/4Ju/AP4QeRrXiKGTxfrcJV1u9TVRFE/rDbL+6X6ne6/3q/QuGG3togq5VV6DPFayjIGD0qN4kxtxwa/JcZjsRip+0xNRyfm/6t8j9py/K8LgafssHTUF5L+m/mySPvUlFFc56IUUUUAQn7orjfHQ3eEtSUdfsk/8A6Aa7I/dFcZ46Xd4W1Bf+nWb/ANANEfiXqi6fxL1P4CtHLHTbbcc/uk/lWsrLnbnFYOj7k0y28zr5SZ/KtaOTnctf246fupn9ZUauiNKFvkDManhbMhaqMcjSNtboBU+5cFa46lI7qczUV8mrSt/FWSsm1VWrisGHFcFSkzthOxoLIuPmJH0q4kjfxVlblxirKyN92uCpROqEjW8zn2/z7VNHIuf92s5Xb71SxyH/AL5rhqUTspzua6sWNTxybW21nrIrDvU0fzHIrz6lG50wn0ZrRtgDcauLJuxWSrchs1aVv4q4J0jojJmkpwavR/IKyY3XmrEbfrXDVpG0JczsayP3qaNmYiNR34rPt1kuJo7W1RpZZnEcccQMkju3RUQfMx9lr9a/2U/+CY/irxjLD44/aLibStIGyWLRQwFzdbuQLlwf3Sc/NGh8w8hmX7teRmOMoYWn7Sq7eXV+iPE4g4py/JaHt8bUtpol8b8kuvqtPM8t/YO/ZDvfj/4zg8f+NLdk8FaRch9zDauo3MJG2JN3WFWGZXX7zDYv8eP6YrWySIZB5OKyPC2g6N4Z0C18N+H7SKxsrGNYbeCABY4404Cqo4AHYV0xJ2jPHvX5hmWZVMXVc3oui7I/kbi/izE5/jni62kFdQgtoq/4t9X19CxRRRXnHywUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAf//W/v4ooooAKKKKACiiigAooooAKKKKACiiigAqGdtqVNUM/wDqzSewHyN+3QS37IPxJDdtAuv/AECv5Ip5t0jcHrX9bn7dIz+x78Sj3/4R+8P/AI5X8jVxN+8YY71+1+Ftng8R/iX/AKSfiHihC+Pof4H/AOliMcmm7t3fNRGTjpUDP6Gv1LkPziMC0zYHymod27nrUfmLjG7n0o8z/P8AkU7M0UETK200NJ19Kr+ZnpTvM/z/AJFLkK9kSbt3OMVN8u32qr5n4UeZx7/59qXsh+yZcRto+U07zv8AZNZ+9qkWTn0pSpWQvZGgsnA7V73+zV8FLz9oX4zaP8K4NyWt2zXGozIcNFYW+HmIPYtxGvu4PavnpJOR/Ov3N/4I3/DeGe38bfFi4XMgmttGtXI4VI1+0T4/3jJGG/3BXzHFuYvAZVWxFP49o+rdk/lqz2uHMoWNzKjh56w3fotWvnoj9tPD3hvRvDWj2Wg6HbJaWVhClvbwRcJHFGu1VA9FAwK6cBX6imonof0p7bTwa/mrV6vc/pOEFFWSH0UUVRYUUUUAFFFFAEJ+6K43x7geD9UkH3hZz4/74NdkfuiuO8etjwbqf/XrP/6LahfEvVF0/jR/n5aPI39j2nOR5KfyrYhk+X05rm9Fkb+yrXd/zxT+VbEbsDur+73TvBeiP6joztFGmJOfmNWY2253Vkq65HNXvMzXDOmelRqmlGyuPlGNtWI32+xrLWQqoVTVqNvMX/drhqUzupzubCtuHWrEcnPWsyORfu1ZjZfvZrz6tM6oN3NZZPlHNTRs1ZaycVcjn4HFcFSkdcGaSt3FWEbHK8VlxyHliPu1eVlyOa4KtI61UNFWYY9M1bjZd3yngVmRt8m6uy8D+DfF3xB8SweEfAOm3GsardH93aWqb3x/eP8ADGi/xO7BF9a83EckYuc5WS69DSeJhShKdZ8sVq29LepnRfN93ndX0/8As6/so/GX9prUlHgCxW30mF9s+sXmUs09RHjm4f2j+Ud3FfqH+y9/wSd0qwEPjL9pqeLVrriRNBt2LWUZ/wCm8gZWnP8As4EfHzb6/aHR/D2m6HZQadpUSW9vbosaRRIEVVHRQBwAPQcV+bZ1xjSgnSwWr79Pkuv5eTPxzinxepUVLC5LHml/z8fwr0W835u0e1z41/Zi/YX+Dn7OVkmq2ts2s+Iyu2XVr0AzEMOViQfJCn+ynJ/iJr7h+zwIS0YqcwKwy3509lbB28f0r87r4irXm6leV2z8Cx+PxONryxGLqOc31bb/AOGXkiZVVV2rwKdRRWJyhRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAf/9f+/iiiigAooooAKKKKACiiigAooooAKKKKACopv9UalqOX/Vmk9gPkX9uVd37HfxKjxk/8I9e/+gGv5C55v37svPNf2Aftr2zXf7JvxJs4zy3hzUCP+AxE1/He0itlmPBOeK/bPCfXC4pf3o/+kn4x4lQbxtB/3H/6UWmk/vcVE0g7Gq/mcfL0qJm21+tqkfn8aVix5i/WgSD6VU8xv8//AKqTe1VyF+yL/wA/+TSNLJjbj8apeY3v+f8A9ak3tRyGkabZeVpB940MxXv+tUd7Ub2pcjK9ky8rFu/605Ztx+biqHmMO+Kl3beelRKDsJ0my95u3uR9K/p1/wCCSGhx6f8AslJqUYAOp63qdw2P9iXyB/47EK/l887+FeTX9VH/AASn2j9irw5IvV73Vj/5PT1+ZeKN1ldOPeovwTZ9v4fUrZnJ9oT/ADgfpBRRRX4QftAUUUUAFFFFABRRRQBH/wAs64j4hnHgrUz/ANOdx/6A1dv/AMs64r4gc+DdTH/Tncf+gGiPxL1RUPiXqvzP89zRZGbSbT/rin8q2Ek2r1rm9Fbdo1mv/TCL+QrWjZYztzX+gPsvdP6XpVLpGwrLn5atLIuRk1mLMueKshvl3VwVaR6NGoakbrzUyuwHyms1ZP7tWoW3c159Wkd9KeprRsvm/hViNhxWakrK4qxHI20N61wVKZ3wmjWVs4q1HJtYCs9G/hqxHu3BTye1edVhbU6YTNSJlbO3p3qw0kcMZmmYKg6knp6V7h+z1+zD8aP2mdbGm/CjTPPs4323Op3BMVjAe4aX/lo/X93GHf8AvYr+jX9lf/gmp8Fv2fHg8WeIgfFniqPDLqV7GFjt3I5+zQ5ZYv8AeJaT/br4XiTizB5Xem3zVP5Fv8+kPm7+R8txDx3l2T3pyftKv8i/V/Y+evZH5G/ss/8ABM74y/HcWvir4iCTwb4ZmxIHmQHUrlM8iK3fiFf9uZd3pH3r+h74Gfs3/C79nnwz/wAI18LtFi06OQgzzk+ZcXLL0eaUnfI31OB2Ar222t1jlEpJ24xnPWtKEADbjb7V+J5xxFjMyl++dodIrb59363P5/4j4yzLOpWxU7U91Tj8C833fm7+Q+ziaJSCu0dhV2iivDPlwooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//0P7+KKKKACiiigAooooAKKKKACiiigAooooAKil6VLUM3QfWlIGfOv7V0Yuf2aPiDCMfP4c1Ref+vaQ/0r+LmCTdbRMx/gQ/oK/tc/aJtjd/AbxrZr96XQdRQf8AArd6/iTtbhZNPt5GH3ooz/46DX7Z4Pv3MZDzh+Ukfk/iLSviMM/Kf5mn5i/5/wD1Ugf1qjuX7y/lTfM/z/kV+z2Z+fQpI0GYEVXaSRD8lQiZsfLk03zJD0yKTima+ySLeVpdy46is9ZNh9fpR5i7sYpchp7BF/K0u7n5SM1n7t3fNG9f7pqvZaFxoov7t33iKXdt56VQ8xf7tS+dL/cP5UvZxNPZRL/mbV3V/Vp/wSjbd+xN4ZI/5+9V/wDS6ev5PFk3Eds1/WF/wSi2/wDDEfhdl/iutVP/AJPT1+W+LELZZR/6+f8AtrPsOBocuYS/wP8ANH6QUUUV+AH6yFFFFABRRRQAUUUUAFYur2sV5AbKVdyTKY2/3W+U/wA62qoXqIyAHIPqO1KTsg16H+eBquj3nhrXNR8MXqGKbSr26spI2GGV7WZ4iCP9nbVVZOPlr7y/4Kg/Au8+A/7Y/iP7NB5ej+MHPiHT3UfKzXBAu0/3kuNzt/syKe9fAscjY29DX98cP5hTzPKcLj6TupwT/wC3rLm/8mTP6ByzGqvh6ddPdL+vlsaEb7hvX9atKzbdtZ8cnljap4qwGbpXXVpanu0Zs042/dhatwttBrLhf5gueKtbvvHPGa4KtM9GlPuaSth8VoL83SsVZoIcNI4XsMnq3YD1PtX6qfsqf8EsPjb8dVt/FvxS8/wN4Wlw6meMHVLmPg/JA/EKk/xTfN6Rmvl89zfA5ZR+sY2oow6d3/gW8vlp3Znjs6wmAo+3xdRRX4v0W7+R+eXg7wh4x+IHii08FeAdLutY1i9x5FnZxmWVl/vYHyhF/ikdlRf4iK/eL9lb/gkDbwtb+L/2qp4rqRWEieHrKQtb/S6nXaZT03Rx7U9S9frt+z3+zD8GP2bvCQ8M/CjRY9PFwFa7uWJlurpx/FNM+XkP14HYCvoNLWGJQY1xxjqa/n3iTxIxWNvQwC9lSfX7b/8AkF5L5s/HuIPEjGYvnoZf+6pvr9t/P7K8lr5nGeGfCWj+DtIs/D/hexg02wsl8uG2tolihjTHREXhR9K7wuw+70qFYF2gf3e9WSVHK9a/OHJt3bufmmt7vX+u+7+ZJRRRUjCiiigAooooAKKKq3TtGm5W20APzhfm4zSM6opOeB1riPGHjfwx4D8PT+KPFupW+madaLulubl1SJB/tE7fyr8jfjj/AMFStr3Hh/8AZ90wXxB2/wBraipSEgd4rf5Xf6syD2rpw+DqVnamv8j38g4XzTOqnssuoOdt3tFesnovxfkfsm15aqvmzMFUDJYngD6151c/Gr4Q2lyYLvxRpcMqnBV7yJSD6YLV/Ln8QPi38WPi5dG8+JPiK/1IscmIuYLf6CCHy4sf8Bb6mvOF0jS3GfsUOPXYP8K9WOS2Xvz19D9lwPgDXdNPG45Rl2jDmS+cpRv8kj+vzRfFXhvxLH9s8N38F/Ev8VvIkoH1Kk10EUyeYrjGf/rV/HppVxdeHr9b3w7NNpdyhJWa0ka3fP1jKmv0U/Z8/wCCinxJ+H2oQ+H/AI0PLr2hghRepGPt1sq/xHav+kJ/e/5a4+7vrKvlE0r03e3keBxD4KZngaU6+X1VXS15bck7eWsov0TTfqf0FA7F9KTeSnJ/SuM8IeLtC8aaBb+JvDt9DqFleRrLbzxMGjkRhkEEfWu1+8c/pXktW3PxqUXFuLVmv62JqKKKgAooooAKKKKACiiigAooooAKKKKACiiigD//0f7+KKKKACiiigAooooAKKKKACiiigAooooAKayhhg06igDivGWhxa94V1LQ5eUvbSaAj1EiFT/Ov4PtM+XSbVW6+TEv/fKgf0r++6Rgq7cZ7V/Bp4t09dE8VazoESGMafql/aBT2W3uJYwPyAr9o8HKkfaY2l35H/6WvzPzbxBotvDTX95fkzG8z/P+RTfMz0qm0nHWmeY38PFfu3sj8/VPS5daZcbc4NRGZv4Wz+H/ANaqm5jyw/GhZG/hwRR7I1VO5c8wY+U80eZ/e61R83byOaPN3fM3Bo9kbKncveZ/n/Ipvmt/e/z+dUvMT1pd60eyNFSL3mbuW5p3nD+/+lUVfj5TTl25+aj2Rr7FmjHJyvfnrX9Zv/BKD/kyLwt/186r/wCl09fySrJtxtO3mv61v+CThx+w74U/6+dV/wDS6evybxcilldH/r4vymfVcIU7Y5v+6/8A20/SSiiiv56P0sKKKKACiiigAooooAKqz25lwQ2MVZAI6nNLStfcD87/APgoL+xbp37YHwXfQLCWOz8U6E7Xug3kuQkdyww8UhXnypk+Rv7p2vyVr+MnxX4Q8WfDrxZqPgb4gaZNo2t6RL5N7Y3PyvC//oJRuscibkdSCrV/odSFmTEdfFP7Uf7DPwI/a20yKD4n6WRqlpG0dlrNkwt7+2B5ISTncn/TORXT/Zr9X8O/EyrkClgsXFzwzd9LN031aTaun1jda6rqn9Vw9xJLAv2VZXpv713fmu637H8QQ6irvmFz0r9rfiR/wQl/aB0C8eX4SeMNH8QWOCUj1RJdPuR7FoxPG/12p9K868Of8ET/ANtbVpdmtXHhnSY88u99LcNt9hHbj/0Jfwr9/XiZwxVpqqsdFLs1NP7uS6/H1P0zD8U5Y4KbxCX33/8ASD8nYjzu9OTX1d+zR+xx8f8A9qy5Evwu0hV0QPsm1y/3RWCc8+W/353HPEO5d3VxX7zfs5f8EXfgz8Mbu38S/HS+bx/qcJWQWksf2bS0Yc/8e4dmm/7bOyf7Ar9j7HRLHTLGCw0y2jtobdFjiiiULHGijAAUcAD0Ffl3FXjPSip4fI4c0v8An5NNJf4Ybv1bS/unh5v4h04J08uhd/zPZeier9X9zPzj/ZL/AOCZvwF/Zr8nxVdR/wDCV+LUHGsahGF8h8c/ZYAzJB/vDdIe71+k505dzYYYIxnB/wAasRW7Km0jJJ56VcZSVPNfgmOzHE4+vLE4uo5zfV9uyXReSSR+X43HYjGVXWxVRzm92/628iWGPyownpUtFFcxyhRRRQAUUUUAFFFFABRUXmx5Kk1nzatp9vG008mxUG4kggBfWgLoHm2vuC/KnfPXNfD/AO1B+3L8OP2d/M8Owp/bnih0Bj0u3cKYt3RriTDLEmO3zO3Ze9fGf7Wf/BSMzXN38Pf2bLvzF+aK48QAZQEjDLaKw+Zl5zKfkU/cyeV/HSS4uZ7ia8uneaa4YyTSSsXeR25LMx5Y+53GvosBkU5JVMRoui6v/I/buBPCSrjlDH5ynGi9VT2lP/E7e5H/AMma7L3j2D4u/HD4n/HvXh4i+KGom42NutrOMGK1tv8ArnGD97/bcl29e1eZIyhSqnJ9azd5QjAzVgTlV+QD8q+iVOMY8kFZH9PZbl2FwVCFDDU1CEdktEv689Xu9zRV2Bzuq0rNx83FZ4ZWPy1MrNj1/GsJwPT0Zd+VlKswwabHbxxptXke5qBX9VFTeY23aq9qjlaZlOD6H6O/8E5f2g7z4f8Aj9Pgd4guB/YfiB2ewMhP+j3w3MUH+zOAfl/vj/aNfv8AxtIR61/HDBc6hpNzBq2ksY7vT3S6gcHBWWE71P5iv64vht4ysfH/AIG0rxvYKY4NWtIbtFJzgSqGx+GcfhXzub0FGSqrr+Z/JvjXw5TwWZU8yoqyr35v8a6+sk7vzR6ODkZpaZH9wU+vHPxcKKKKACiiigAooooAKKKKACiiigAooooA/9L+/iiiigAooooAKKKKACiiigAooooAKKKKACiiigCq6ZTA71/En+2T4auPB/7WXxI8OygII/EV3cIo6BbzZcr+k1f22s+xtvev5Mv+Cu/gh/CP7ZF14g4EPiXRrC+UgYBlt91tJz3P7tC31FfqHhJio0s6lSl9unK3qmpfkmfGca0OfCU6i+zL8GmvzSPzP3tQ0u2qe5V+7Sec9f01yH5tCloWefv81G0i56kVCZOPehZOPmo5DphR1LlRtIqnb3qv5i0eYtHIbQo6ljzG9qk7VTL+lHmce/8An2o5EaqiXlbFBdiMVR8xakVW/iIqZRNPZFtWxw1f1wf8EmT/AMYNeE2xjNxqn/pdPX8ircDqK/ro/wCCTJ3/ALC3hJvWbVD/AOT09fknjDBLKaH/AF8X5TPpOFoWxcvR/ofpPRRRX85H6AFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQBVHzASEcDvUEsbLEUj4Zen41BOzHqQoAPJFeY/FH4p+BvhH4QvPHPj6/j07TLFVMsrdeuAAF+Zix4VAuSelOKlKShDVvbzY6dKdWap0023oravXordTrPFPizQfBGj3XiLxRdxWWm2cRmuLiZgkcaL1Yk8AV/Od+2B+3R4g/aAuZ/AXw8eXTPBwIWXIKXGpAd5P4o4P7sf3nH+twPkryv9rD9sDxl+1Brv2Ty5dK8J2j/wCh6YzZeVgRiW5ZQAzZ5WM5SL3bmvklX2/nX3mU8P8AsEq2I/idu3/BP6a8OfC+GCUM0zdKVbeENGqb/vdHNf8AkvrtqrMuNvQ9OO3tUisxPWs9Gb72RViORmzuIr3ZQ02P3ZSNBWOdpqbe1ZvmMvDcr7VaWRdtc06WhcZ2NDfz8xxU0e3d1Py1m7s/dOKmVtoG7rWE4dTeM0bEcm7Ip4dQeazlbdViGVsH/ZrmnB7lxZox7WcbOhNf02fsR3JuP2UvAMkzFv8AiTxDJ6/Lkf0r+YgTpEPNkOAnz/lzX9Rv7H2kS+H/ANmLwHo90oEkWi2u7Hbeob+teHnSSpQ9T+f/AB+nBYHBR+06kv8A0n/hj6ji/wBWKkqOL/VipK+aP5hQUUUUAFFFFABRRRQAUUUUAFFFFABRRRQB/9P+/iiiigAooooAKKKKACiiigAooooAKKKKACiiigCJQrHj8q/Af/gt18NZrnwZ4G+L8Me7+y7640i6kA+7FqCCSIt7edBj/ecV++jER5YV8i/tvfBmf4//ALLnjH4aWMayanc2RudOGMkXtmRPb4/3pEA+jGvb4YzR5fm2Fxb2jL3v8LvGX/krv8jzM6wv1jBVaUd7XXqtV+R/FO0nXkEe3SoWlVu1VkuluolulBUShX2sMEbucH3pvmf5/wAiv7Z5U/eufkEIMseZ/n/Io8z/AD/kVW3tSb2qlSO2lSL3mZ70eZ71Q8w+tHmH1p+zR1KCLrSfjTvM461R85advX+LgVn7I0VIuebt96b5intiq3mJ60qtzg8U+WJtGiWu3Ff17/8ABJL/AJMV8I/9d9U/9Lp6/kCV14X+tf16f8EjHZ/2EfCjN1W61YH/AMD56/H/ABnillND/r4vyme9w/S5cVJ+T/Q/TKiiiv5rPswooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAqq4wJB0NV5pioJU4A9cCq7uqtvwOD6+tfA37XH7ePw5/ZksZPDVki654umjzBpUUm3yg4ykty+P3UfdR99/4R3G2Fw1bE1FSw8Oab/q/p5nZluW4rMMRDCYKm51JdF+Pol1basfQf7Qf7Q3w4/Z28Hf8Jp8Q74Qo+6O2tIwHubyXAIiiTu2Op+6o5Yhea/mD/aK/aZ+JH7TvjBdf8bMLbTrORzpmlRNuhs0buThfMmYcNIfogA4PlvxP+K/xA+M/jOXx58TdSbUdRlBWMYKQ28Oc+XDHn93H/wCPN1Ylq4SPdGMZr9TyThungV7WprV79vJfq/kj+o+A/DvC5PFYvFpTxL69IJ9Ieb6z+S01NH/VgLtJCjA9qtCbP3eKyPMf1q7HJz0r2KkEfq/MjQWRcDI5qZZFHUVm+Z/n/Iq0pyK5ZwRopPoaCspxViPczjd0rPjZVI+bJ9Km8z3xXNKGhrGXRmksnPpUyt/CazVk+brVrdzt61zzpaGsHqaEbe9WVkZT1wDWYrbasLJu+XH61yuFtS/aI6PQ/D934x8Q6d4N03L3Ot3cGnxqOxnYKx/75JP4V/YTpGk6VpthBpumxCOC2jWKNF4CogwAPwr+cj/gnD8MJPiD+0ZD4ou4PMsPCdq96zHp9quA0Vuv1x5kn/ARX9JirGhGwYzXyWf1U6kaXVb+rP5U8cc4WIzWhl8JX9jFt/4ptP8ACKj8y2qrGu1elOoorwD8TCiiigAooooAKKKKACiiigAooooAKKKKAP/U/v4ooooAKKKKACiiigAooooAKKKKACiiigAooooAKyJrWWSMbVIb6iteipaT3A/ip/4KHfAOT9nP9qzxJ4XsIDDomuv/AG7pRPTyLxiZUH/XK48xMf3CnrXw+0jfwiv6zv8AgrD+y5d/H74CSeNfCln9p8T+Bml1GyVBmS5s2Ufa7cerMiiRB/fjUd6/knjnjmRZrdg6OoKsOjBhwR/vV/X3hnxDHNsngqkr1aVqcu+nwP5wWr7xZ+W51lzwuMnZe5LVfPp8nf5NFrc33v0zUfmc5bioG3YLZP50iszD5ua/RuRnLTVyxGzM1DNzljVTzG/z/wDqpysduWqlFHZCBZ3rR5xxtxVcMrcUb1rP2R2Qp30LSybhnAqbetUxJGq5zTvM/vUciRtGiWmZcZU1/Xx/wSDYv+wh4YZun27WcY9Pt9xX8f8AG291XoCQM1/Zb/wSx0U6H+wh8PLdozG93YzX7KRgg3lzNL/JhX4v42OMcpw8O9TT5Qd/zR7WT0Wqzl5f5f5H6G0UUV/M59IFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUVUnkVGX6HpQDIlnjhQK5zzg1ja14l8PeHtLuNd1u8isrS0QyTTTOEjjRerM54Ue5r4R/ak/4KF/A/wDZwmuvDE0w8Q+K7cYXR7BwZEc9PtEnzJAvf5/nx0Q1/Oz+0N+1p8av2ntR8z4j34j0dG32+jWgMdnFnoXHWeQY+9J/wFUr6rIuEMbmFqklyUv5mt/8K6/gvM+54Z4AzHN2qrXs6H87W/8AhX2vXRLzP0w/a0/4KrXmqLdfD79mNylu42SeI5YyCVYYItInX73X97INv9xG61+L097d393NqOoyyXNzcSGWeaVzLLLI3VmYlixb1LVlrNlc5qRZlUe9fq+W5FhcBS9nh4er6v8ArstD+lOG+F8vyWj7LB0/ee7ern6/5LTyNBZG3dMVcjmZWDdfY1lrLuHy1Nu2/M1dc4M+ojVaNZmVjuNSLNz83FZUUitwCat/KpDNXFOB1RnoaQkbIXHHrVpW9TWesm4gr0qbe1cc4FRlYvLIqt1q4rLjDVlDoKnWbna2KwnS0OhOy0NRTtPNWI3+Ysx47Vm7mUjkn61YEm07a5pwuaxm7Gh5nvSSTpBG8sh2ooyx/wBlarRvzzX2J+w9+z9L+0H8cbSx1WJn8O6AyX2quOFYqWaC39/NcZYf881b1FcWJnCjTdWpslf/AIB5edZxQy3BVsfifgppt9L2tZed20l5n7M/8E8/gk3wf+A9rqOt2/la14pYalfIwG6JWBEMR/3ItuR/eLV+ggiVR8wrOs7WKFFgjP8Aq+AK1ASXLHpX5hiK0qtV1J7s/hPNMyrZjjKuOru86km383t8lZfImooorA4QooooAKKKKACiiigAooooAKKKKACiiigD/9X+/iiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAzZclDtHOOK/kJ/4KffsXt+zV8WG+JHgO0K+BfF9y8kIRf3en6lJl5Lc/3Y5W3SQdt2+PsK/r8aMOPmFeTfGD4TeAvjN8PtS+GnxC05dS0fV4jDcwMSpI6qwYfMrowDoy/MrAEdK+m4O4qxHD+YrFw96nLSpG9rw8vNbp+q6nnZnl0cZRdP7S2fmfwNs207cGm+Yv+f8A9VfWH7ZH7H3xE/Y3+I3/AAjHiYSaj4f1CR/7F1ophbtF58uTHCXCD/WJ/H99PlJA+RPM3DK1/a2VZjhcxwsMbg581OSumvy9Vs1unp2PzuVGdOo4TVrfgXN603zOfb/PtVTzD60nme9ejyHbSLnmLR5nPt/n2qn5nvS+cvTHPrVeyXLzHfSiXPNZeVpPMWqgZgOtPVufmNY+zuzrhBJF+207VtbuodE8Pwm41DUJY7O0iUZMlzcMIolGP7zso/Gv77/gx4Fsvhb8KfDnwzssGLw7plppqkdxaxLFn8dua/mH/wCCPX7KmqfFn43p+0H4ltyPDHgadxaFxhbrV2jwAPUWqMZGP/PVkXsa/q/hiijGI6/ljxo4gp4vM6WW0HdUOZy/xysrfKMY+jdme9l1Hlhz9y/RRRX46egFFFFABRRRQAUUUUAFFFFABRRRQAgOaWqJnKx7249jgVGt5uU/MMikncFrsXQQw44FIAeQOayRLIH2r39+lfMPxZ/bS/Zl+CXmW/xF8b6Zp92mSLRZPtF0204wsEW6Q+n3eO9aUaFWtP2dCDk/JNv7kmzXD0ateXJRg5PyV/yufWG1mUYbgdeKxY72INmU8da/DT4tf8FtfCmnrJp3wI8KXerynhb3WHFjbfURAPcH6Msf9a/Jj4zftuftOfH0Na+N/FM1rp7bs6bpK/YLYo3ZvLPmy/8AbSUr/s19xlXhznGMtOrFUYd57/8AgCd/vPtso8Os2xjU6sVRh3nv9yd/vP6Sf2h/+CiX7Nf7PtxcaBqmrnXdejbadJ0jbc3KnGf3rhhFD/20dfpX4V/tFf8ABS39oj47m40LQLkeCvD0oKi002Qm7lRu015tV/whCD/aNfnBbwQ28It4FWJAchUGwA+uFq0si/8A6q/TMo8P8ty+05r2tTu0rfKOqXzu/nqfrvD/AIe5Vl1q1Re2qLrO1vlDVL53f5mhbxxwoVjUDccnAxlm6k+p9/vVc3MfucCstW2nNWxNxxX1NSkfolObRpiVmPUfhVhW3YY1lxt82FBHFWFb+8Oa4p0jthO5qVNHMzfL2HFZsUmc7eKtK21flrjnSNYs0F/1nmdqsxSFTisxJN1WlZcdc1yTgaQnZml5m5h61aRsZ3HNZKsoHWrUcjJnacVx1IHUppl9ZFzu5q0DkVQ8zj5jmpY5ufasKsFY2jI0VkbNTbt2S5rNWRlPBqZpMYbDEsVChQWJLHAAA5JYkBQOWYgVzSh0NFPl1kdj4U8NeIfGviTTvBnhG0a+1bVZxa2kC/8ALSZvfsqgF5D/AAoCe1f1Ufspfs9aP+zV8LbDwLZOt3fSn7TqV4Bj7VeSD5374VcbEHZAK+U/+Cev7GK/BjQG+LPxPtM+L9ThVYbdzzptrJyYeGP72ThpT/DgIOAc/qVDDBbIqW4Ix05Jr80z/Nvbz+r0X+7X4v8AyXT1Z/KXilxys4xP1DAzvh6T1a/5eTV1zf4V9no3eRo0UUV80fkwUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAf/W/v4ooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACoZI/MxzjHtU1FANHiPxh+DHw8+Nvw/v/ht8T9Mi1jRtRXE1tMO+fkZWHzI6nlXQgq3Ir+U39sn/gl78ZP2ari88bfDaK58aeB1JcXFvGZdSsIz2uoIhulRf+e8KtwPnROtf2MOgMR4zmq5iDKBjA7eor6jhTjbMuH6/tMFLmhL4oS1i/Nfyy7SXzTODH5bRxSvOPvd+p/nSw3kF1GssBDxndhlOQdvvVhZI+559K/s1/aO/wCCW/7K37SF9P4k1LRpPDXiG53NJq2hOtrNK7fxTRYMEx/2nRm96/In4l/8EJfj5olxLN8JvGOjeILZdxjTU4pNOuMdhmMTxFvfagr+lMi8ZuH8bCKxspUKnaS5l/4Erp/+AxPnJZNiaT91cy8v8m0fiFRX6YS/8Efv2/be48r/AIRjSZlB4aLWoNh/77RT/wCO16R4J/4Ik/tl+JLkN4svPDvhuAsocyXcl9JjuRHDEqn6GVfrX09fxF4Zpxc5Y+nbyb/9tTf3ocMJiL2jTf5H5FB1AxnnrgV9z/sXfsHfFj9sbXodT05JdF8Dwy4vtecAeaqn5orJH/1srdPM/wBVF1YlgFP7i/AH/gij+z18N7mLXPjJdXPxDv4wG8i7UWumK47fZY2YyjP/AD2kce1fsZp2h6PomnQ6Vo1nFa21sixQwwoqJGi9FULgKF9BX5Jxj4105UpYTIoNyentWrJecIvW/nJpdUrnt4bL3pKr9xwnwi+FHgf4N/DjSfhl8OLCPS9E0iEQWtvH821c5JYn5mdmJd3b5mckmvWlBUnHU0yMeUgGMAdqlGV57V/OjlKcnUqO8nq276vq9er6nr9CSiiirERlO9QF1GQwyB1rPudUsLeB7m4lWOOMMXZuAqqMkk9hgHmvwd/a3/4LWeC/A+rXfgn9lWzh8W6hC3lya1dMy6TEy8HyQm17plPcMkX912r1sj4czDOMR9Vy2i6k+ttkvNvRI6KGHqVpctNXP3nkvVWQJtOSM15D45/aH+Bvw0lMPxD8YaNobFtuL6/htzuzjGHYGv4nvjB+2J+1D8fJp3+KfjfVLy1nPOn2kpsLELn7ohtvLDD/AK6s/TvXzNHZ6fHKXhtog5PL7BvP1P3jX7Pl3gRiZU1PH4uMH2jHm/FuOvoreZ9FhOGlNfva33L9W/yR/cBrH/BSz9hDQ5jBf/FLQXZD83kXBnA/GJWFZA/4Km/sCgf8lN0j8p//AIzX8VUc0oH3iPxqZZ51Pyuw/Gvd/wCIE5al72LqfdH8rafez2KfCOFe9SX4H9ocn/BVf9gSBS3/AAsjT3/65w3L5/KCuRvf+CwX7Bdm3lR+K7q797bSr6Ufn5Ffx3LdTf32z9TTvMkbJYULwRyqPxYiq/8AwBfoehT4IwDetSX3r/5E/rN1z/gtZ+xvppxpY8Qan7waVLH/AOj/ACq8s17/AILq/A+1XHhXwP4j1Jv+mxtbUf8Aj0zN/wCO1/MWu043KMVYjYq/oK6IeDuR05e+6j9ZK34RR6uH4FypfGpv/t5/pE/fjxh/wXS8T39o1v4I+Glvayf8s5dS1Yy49zHBbFT9PNr5R8Yf8Fc/20fEyyRaLf6N4djkGCbDTxNKPpJdSSr/AOQ6/LtZG+7171YEmPm7161Dw64ew754YRN95c0vzeh9Dg+E8mpWmsNF+t3+bPcPHn7Rf7QHxTLf8LF8ca5q0b7t0D3jxQEN28qHy4scD+GvIbeO1tVK2cSQg8sUAXc3qcDmqu9amVuML+FfQUsvw+HhyUIKK7JJfkkfV4alTorkowSXZJL8ki/vZV2rxU6zbh8tUVkX+LrUyttXpis5076s9KE09y8sjYG41N5i7gqn71UVdsVMrAH0Nc86Wh0wmjUWTotTRyNWbHJ8w3VaV/SuGcDoU7I1PMXGc4qaOTgd6zY3Una3SrCleNprjnS1OiErbGp5nTjrVhW6LWap/vc1MsnI5rinSN1NmkrYqbdtI4zms9ZG3+tWo2Vl2scmuWdI2Ts9TQVttTKzBthOc1SVm3VZV/WuOdLU3i7MvBm6VYSTjpWercj0q3ax3F7dQ6dp0Tz3Fy4hhiiUvLJIeAqqOWLegrmlSVrs3lNRjKc5WSLfmLGPMbgd+/3uB9ecDC/NX7zf8E/P2DbnwpJY/HX44WQj1Y/vdK0uYZ+wq3SaUdPtB/hH/LIH++TjX/YX/wCCdj/Dae3+MXx8tY5vEqYk0/TCVli00jpI5X5ZLnnqvyRdFy3zV+wtvEkacLgjPFfmPEfEaqN4bCPTrLv5L9X16aH87eI/iZ9bUsrymf7vVTqL7XeMevJ3fXZaaydp9mtsWZSCGA6DFalRxqy53VJXw5+HhRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAf/9f+/iiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAY7BRzSc43evWmzYKFTXzf+1R8VZvgV+zr42+MNuokuPDWi3d9bo3IM8MZMef+2hWlSp1KlWNKmruTSXq3b9UNK7sfzz/APBXH9vXVfH/AI41P9lL4TXr2/hrRZDbeI7m3bH9o3i/ftMj5vIg6TAf62X5G+RCD+HKtHu+UYHy4HYVXWS6kJe/laa5cs88rtlpJGOXcnuWcsfxpysGYqvav784S4UwvD+W08Bhkrr431m+rfz27LTuz6rBRjTjyIuFm6VIr9PWqNSKyjC19DOJ9Bh52L/mN/n/APVUqssZ3MTVJWCip1baawdI9mhO9i0snI29KtK26s/etSLI0YJWuecD2KNU0E+9VhWxWWrbqsK24VyzpaHp0qpoRyNmpvMblvSqKyc/LU0cnTd1rjnDoejSq6Gkp3LmplkwRWf5i1YWRdorknS0PQpVC95m476sNI3FZq/LIGqxHIua5p0tDshVSNDO35qm3bVDd6z1kXIqwJnzhDXJKJ0Rqqxobtqg1a3KuGbOcVmKxYe9TrIwrinSOqFXQ1Fk5+WplbjdWfHJ83zVYEi9jXLOkbwnc0I2bnmrI6Cs5ZmXpUyzNtrilTOiEzTVv4vSp1kXNZqyDAq0r5Ncs6R0KaNRZI/vZ+aplkZiOlZbXUdvG00xCoOrMQB+Zr9Hv2WP+Cb3xf8A2gVtvFPjYS+D/CzYYTTR7dQulH/PGBx+6XPCySqOOQh6jxM0x2GwVL2+Jmow/PyXdnHmue4PK8PLEYyooLp3fklu35JPu2j44+GHww+Ifxs8ZQ/D34YaY+q6pcclUOyOGPvJNI3yxIuD1+ZsYUFuK/pR/Y0/YE8Bfs4wL4z8SyJrvjJ02vqDJtjtAwO6O1QnCL/eb77/AMWBxX1J8FvgD8NP2e/DEfgz4Z6VFp9mx3zsCzTTyAY8yV2+Z39WJ+mOle/JFlWWXvjNfjvEHFNXHXpUfdpfi/Xy8j+beMvEfF5w5YXCL2eH7fal/ia2Xl163J1jVOVp9FFfJH5wFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAf//Q/v4ooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAI5G+T618a/t8fD/AFn4o/sbfEzwH4eRpb7UfDt8tvGgJZ5o0MiKMd2KgV9lfKTtFQyQ54Y5/Cqw+InQr08RT+KDUl8mn+gz/N6ivIbuFbyI5SYb1/4FzVlZNp+UfjX6Sf8ABTj9hnVf2Rvizd+OvClmW+Hnim9eWwnQFlsLqcl3s5f7il8m2bow/d/eUZ/NPzPKwjKQ3oa/0R4cz7CZ3l9PMsHPmhP74uyumuji7p/ee/h61y9u298VMrdOeaz1bdVpflxXqzpHv4arcuK3HzGpo5Wb7xqh5jf5/wD1VOrbTWM4JHs4efwl5ZI87cc1NvWqKt/FUyturmnC569GqXFODU3mY71T8z/P+RTlbcK5Jw0PUpTLyvz81TBuQVPFU1bNSK2K5Z0lc9KnM0hJ/fNTLJyFzWWrZq0rfxVyygdsJ9jT8x/WpVfuprPjk46VMsuDXM6d2zrhV6F5X9TUybWqiknmErj7tTK22uWdI64zZeVgrAVaSZQPmBNZqt/FVpJOOlcc6eh1QmzSSTc3WpKz1baRx7VbVgorkqwSV+Y6IVdNDQjZeeanjZiD39Kz4v8AWpD/ABzHEaAEs59EQfM/4LX318Bf+CcX7U/xwWHUpNGXwnok2GN/re6KRkbvHaDbM3/A/KHvXiZlj8HgqftMXUUV5vf06v5JmGMzrCYGn7TF1lFebtf0WrfyTPiFZI1JdmCoBkkngfU9q+q/gB+x3+0F+0q0V78OdFa30Zz8+s34aCzCnqY9w3zk46Qgr/ecV+9v7Pv/AASn/Z4+DksOueMlfxvrUAVluNUjX7NC/YxWq/u1x6vvb3r9NbPSYbK3jggCosa7VCrgBfQDPFflGe+JENaWWQu/557fKO/zb/7dPy7PvFpK9LKKd/789vlDf73/ANun5r/sxf8ABM/4LfAO7tvFfiVP+Eu8SwYKX1/GBHbvnrbwKdkf++d8v+32r9LIbdohIyLycd6t+WCPU05lPzBTwcdq/K8Xj8TjKvtsVNyn5n41mOZYvH1niMZVc5+f5Lt8rE/lR7g3cdKloorlOIKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/9H+/iiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAPOvHXw/8JfErwle+BfHelW2raTqUbwXdpdIJIZY5ByHU9R+vev5nf2t/wDgh/8AEXwlfXnjT9kS5/t7SmZpP+Edv5xHeW4/u21zKypMg/hSZkdenmNX9UYOcnpVeRFZWV+Q3GK+i4Z4vzXh6v7fLatk7c0XrCdv5l381ZrozalWnTfuH+c34r8LeKfh54kk8G/EHS73QNXjPzWWpQNazj/dVwu8e6bl96xy7Z2BTn0xX+hR8TPgz8KvjL4fPhX4s+HtP8R6cQSLfUrdLqNT6jzA20+4wa/K34tf8EOf2SPGskmofDW71jwLcOcxxWFwLuzVv+ve6EuB3wjpX9DZF9ITA1oRhm+GlTn3h70f/AfclH/yb1PZw2awWk42/E/ktVuPmNTLnPFftx8Rf+CEv7RWgyyT/C7xhoXiSD+FdQjm0uc9+oNzGT/3yK+OPGP/AATF/bz8Ds0l98O7jUogMmXSby1vR/3wJI3/AA2V+kYDxJ4YxtvZZhTTfST5H900vzPew2aUJW99HwrlqlVsDrXpfif4F/HTwXL5XjPwL4j0k9vtOk3S5/FYmWvLLm6s9Nna11CQWsi8FLj9ywb3D7WH/fNfSYbMMJi1fCVVP/C1L8mz38NWU1eDT+ZcVsH5jUyv6VkrqmlsPluoGPtKp/rWhHLGw/durfRgaupFHsUapeV+6mpFYYHNQxw3G7G38hUnlyIPukfUVzTWp6VKqTVajbONxqiZFjG6RlX6sBTf7S0uNd011Co6cyKMfrXNVR306hrK/dTU27cQV9ap6WY9WnMOk771gOlsjTv9cRBmr2jwn+zt+0V432nwb4A8SakrNs8yLS7hIwfd5UjUfXdXl43H4TC/x6kI+s0vzaN54ulS1qTS9Wl+bR5WGXOFqZX9TX3p4R/4Jb/t1+L2BHghdHTcF8zVdQtoMBu+yKSY/wDjufavrnwN/wAEPfjlq7LJ8Q/G+j6NFn5k021m1B9vqHlaBM/8BK18lj+PMgw2lXGxb8nz/wDpCZw4jizK8P8AHiI38nf/ANITPxYXr1yPrUjXNrbusNxIsbyn5FY4dvoPvH/gNf1DfDv/AIIv/sx+Engv/iBqGt+LpU27o57kWVuzd/3dqIzhv9qQ/Wvv/wCFX7KX7O3wVxL8KvBulaNKox5sECmc9smRsyE/Vq+DzHxiyymnHB0JzfnaK/Ft/gfP4nxNwFPTD05Tfygvxd/wP5KfhH+xX+1Z8cJVTwB4I1D7McE3mpqNMtVU991ztdvoiOa/Uv4O/wDBEvVpAmrfH3xjsUDLadoMe0H/AGWupwW/74jX2Pev6BLGzk+0/augPByAc/jW/EVijAQZxX51mvijnWLuqLVFP+S7l/4HJXX/AG6kj4/M/EfNcT7tGSpryV5f+ByV7+iPlP4I/sZfs7fs9Yufhf4UtLG+IG/UJc3V9IR/enmZpPwBA9q+o4YpGTdKgDZ9P/r1bWPODJVnaCOK+Ar16lep7WvJyl3bbf4nw9evVrzdStNyk+rbf5kKx7T8tWKKKySsYpBRRRTAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD/0v7+KKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAprKrfeGadRQAwKMccfQ1h6vomk6zD9l1e3huonBBSeNZAfwYVv0xlUj5qNtgPnjVP2X/2dtZkNzqvgPw7csfvGXS7ZifrmKvP9V/YZ/Y51YH+0fhd4WlJ/wCoXAv8kFfYiomOOtMaNj0rSlia1N3p1JL0k1+TRrTr1ofBNr5v/NHwzN/wTk/YXnbdL8JvDJP/AF4Rimx/8E4f2E0/5pN4ZHsbBDX3ZhPX/P5UYirq/tbMP+gmf/gc/wD5I3/tDFf8/pfe/wDM+NtO/YN/Yt0kh9N+FvheMjpjTIT/ADWvRdH/AGZP2fPD0iz6B4G8PWUifdaHTLZCPxCZr6CVVPbNKY0Xkda5qmKxE1apVlL1lJ/m2YVMTXqfxKjfzf8AmZ9jYWWnwCGxhSFAMBY1CAflWkdo68/WlGzPFOKg81ld9TIWiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//0/7+KKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/U/v4ooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA/9X+/iiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD/1v7+KKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/Z";

function brandObject() {
  return {
    id: CHANNEL_ID,
    name: "FunMedia",
    title: "FunMedia",
    type: "Brand",
    brandType: "Channel",
    flavor: "FullBleed",
    url: "https://tv.apple.com/us/channel/funmedia/" + CHANNEL_ID,
    intents: ["NAVIGATE"],
    isPinned: false,
    appAdamIds: ["1174078549"],
    appBundleIds: ["com.apple.tv"],
    appName: "Apple TV",
    hexColor: "#0B3D2E",
    isApSubscription: true,
    isFirstParty: true,
    isConsented: true,
    isInstalled: true,
    isSubscribed: true,
    isTvAppBrand: false,
    isWatchlistEnabled: false,
    shouldTrackPlayActivity: false,
    images: {
      appIcon: { url: ICON_URL, width: 1024, height: 1024, isP3: false, supportsLayeredImage: false },
      shelfItemImage: { url: ICON_URL, width: 1000, height: 1500, isP3: false, supportsLayeredImage: false }
    }
  };
}

function embyIdToUts(id) { return ITEM_PREFIX + String(id).replace(/[^A-Za-z0-9]/g, ""); }
function utsIdToEmby(id) {
  var raw = String(id).slice(ITEM_PREFIX.length);
  if (/^[0-9a-fA-F]{32}$/.test(raw)) {
    return raw.slice(0,8)+"-"+raw.slice(8,12)+"-"+raw.slice(12,16)+"-"+raw.slice(16,20)+"-"+raw.slice(20);
  }
  return raw;
}

function itemType(embyItem) {
  if (embyItem.Type === "Series") return "Show";
  if (embyItem.Type === "Episode") return "Episode";
  return "Movie";
}

function itemUrl(embyItem) {
  var kind = embyItem.Type === "Series" ? "show" : (embyItem.Type === "Episode" ? "episode" : "movie");
  return "https://tv.apple.com/us/" + kind + "/funmedia-" + String(embyItem.Id).replace(/[^A-Za-z0-9]/g, "") + "/" + embyIdToUts(embyItem.Id);
}

/* Poster image. Fixed-size Emby URL (TV app {w}x{h} template substitution
 * cannot be used: Emby expects maxWidth params, not path templates). */
function posterImage(embyItem, token) {
  var aspect = embyItem.PrimaryImageAspectRatio || 0.6667;
  var width = 600;
  var height = Math.round(width / aspect);
  var url = ARGS.EmbyServer + "/Items/" + embyItem.Id + "/Images/Primary?maxWidth=" + width + "&quality=90";
  if (token) url += "&api_key=" + encodeURIComponent(token);
  return { url: url, width: width, height: height, isP3: false, supportsLayeredImage: false };
}

function backdropImage(embyItem, token) {
  var url = ARGS.EmbyServer + "/Items/" + embyItem.Id + "/Images/Backdrop?maxWidth=1280&quality=90";
  if (token) url += "&api_key=" + encodeURIComponent(token);
  return { url: url, width: 1280, height: 720, isP3: false, supportsLayeredImage: false };
}

/* Lockup item as used in shelves / search results. */
function lockupItem(embyItem, token) {
  var item = {
    id: embyIdToUts(embyItem.Id),
    type: itemType(embyItem),
    title: embyItem.Name || "",
    url: itemUrl(embyItem),
    intents: ["NAVIGATE"],
    channelId: CHANNEL_ID,
    images: { shelfItemImage: posterImage(embyItem, token) }
  };
  if (embyItem.ProductionYear) item.releaseDate = embyItem.ProductionYear + "-01-01";
  if (embyItem.Overview) item.description = embyItem.Overview;
  if (embyItem.RunTimeTicks) item.duration = Math.round(embyItem.RunTimeTicks / 10000000);
  return item;
}

function shelf(id, title, items, displayType) {
  return {
    id: id,
    displayType: displayType || "lockup",
    title: title,
    header: { title: title, supportsSeeAllView: false },
    url: "https://tv.apple.com/us/collection/funmedia/" + id,
    items: items
  };
}

function channelsDict() {
  var dict = {};
  dict[CHANNEL_ID] = brandObject();
  return dict;
}

function errorCanvas(message) {
  return {
    data: {
      canvas: {
        id: "edt.cvs.funmedia",
        title: "FunMedia",
        url: "https://tv.apple.com/us/channel/funmedia/" + CHANNEL_ID,
        canvasInfo: { canvasType: "Channel", entityId: CHANNEL_ID, promptForLocation: false },
        shelves: [shelf("edt.col.funmedia-error", "FunMedia: " + message, [brandObject()])]
      },
      channels: channelsDict()
    }
  };
}

/* ---------------- Emby queries ---------------- */

var ITEM_FIELDS = "Overview,ProductionYear,RunTimeTicks,PrimaryImageAspectRatio,PremiereDate,Genres,UserData";

function fetchChannelShelves(auth) {
  var uid = encodeURIComponent(auth.userId);
  var shelves = [];
  var resumeP = embyGet("/Users/" + uid + "/Items/Resume?Limit=20&MediaTypes=Video&Fields=" + ITEM_FIELDS)
    .then(function (json) {
      var items = (json.Items || []).map(function (it) { return lockupItem(it, auth.token); });
      if (items.length) shelves.push(shelf("edt.col.funmedia-resume", "继续观看", items));
    })
    .catch(function (e) { log("resume failed:", e.message); });

  var librariesP = embyGet("/Users/" + uid + "/Views").then(function (views) {
    var libs = (views.Items || []).filter(function (v) {
      return v.CollectionType === "movies" || v.CollectionType === "tvshows" || !v.CollectionType;
    }).slice(0, 6);
    log("libraries:", libs.map(function (v) { return v.Name; }).join(", "));
    // Sequential per-library Latest to keep ordering deterministic.
    var chain = Promise.resolve();
    libs.forEach(function (lib) {
      chain = chain.then(function () {
        return embyGet("/Users/" + uid + "/Items/Latest?ParentId=" + encodeURIComponent(lib.Id) +
          "&Limit=30&Fields=" + ITEM_FIELDS)
          .then(function (items) {
            var list = (Array.isArray(items) ? items : (items.Items || []))
              .map(function (it) { return lockupItem(it, auth.token); });
            if (list.length) shelves.push(shelf("edt.col.funmedia-lib-" + lib.Id, lib.Name || "FunMedia", list));
          })
          .catch(function (e) { log("latest failed for", lib.Name, e.message); });
      });
    });
    return chain;
  });

  return Promise.all([resumeP, librariesP]).then(function () { return shelves; });
}

function fetchSearchItems(auth, term) {
  var uid = encodeURIComponent(auth.userId);
  return embyGet("/Users/" + uid + "/Items?SearchTerm=" + encodeURIComponent(term) +
    "&IncludeItemTypes=Movie,Series&Recursive=true&Limit=20&Fields=" + ITEM_FIELDS)
    .then(function (json) {
      return (json.Items || []).map(function (it) { return lockupItem(it, auth.token); });
    });
}

function hlsUrl(auth, embyItem) {
  var params = [
    "api_key=" + encodeURIComponent(auth.token),
    "MediaSourceId=" + encodeURIComponent(embyItem.Id),
    "DeviceId=funmedia-tvkit",
    "PlaySessionId=funmedia" + Date.now(),
    "VideoCodec=h264,hevc",
    "AudioCodec=aac,ac3,eac3",
    "TranscodingMaxAudioChannels=6",
    "SegmentContainer=ts",
    "MinSegments=1",
    "BreakOnNonKeyFrames=True",
    "h264-profile=high,main,baseline",
    "h264-level=51",
    "TranscodeReasons=ContainerNotSupported"
  ];
  return ARGS.EmbyServer + "/Videos/" + embyItem.Id + "/master.m3u8?" + params.join("&");
}

function playableFor(auth, embyItem, hlsOverride) {
  var playableId = "tvs.sbd.4000:funmedia" + String(embyItem.Id).replace(/[^A-Za-z0-9]/g, "") + ":1";
  var playables = {};
  var rel = releaseMs(embyItem);
  playables[playableId] = {
    id: playableId,
    channelId: "tvs.sbd.4000",
    contentId: embyIdToUts(embyItem.Id),
    contentType: itemType(embyItem),
    duration: embyItem.RunTimeTicks ? Math.round(embyItem.RunTimeTicks / 10000000) : 0,
    entitlementReason: "Subscription",
    isEntitledToPlay: true,
    isEntitledToPlayOnDevice: true,
    isDownloadable: false,
    isEmbargoed: false,
    isGeoRestricted: false,
    isItunes: false,
    airingType: "OnDemand",
    serviceId: "tvs.vds.4105",
    serviceName: "FunMedia",
    playbackModes: ["Monoscopic"],
    releaseDate: rel,
    assets: { hlsUrl: hlsOverride || hlsUrl(auth, embyItem) }
  };
  return {
    playables: playables,
    howToWatch: [{
      channelId: "tvs.sbd.4000",
      actions: ["Play"],
      playbackModes: ["Monoscopic"],
      versionPicker: false,
      versions: [{ playableId: playableId, playbackModes: ["Monoscopic"] }]
    }],
    smartPlayables: [{ playableId: playableId }]
  };
}

function releaseMs(embyItem) {
  if (embyItem.PremiereDate) {
    var t = Date.parse(embyItem.PremiereDate);
    if (!isNaN(t)) return t;
  }
  if (embyItem.ProductionYear) return Date.UTC(embyItem.ProductionYear, 0, 1);
  return 0;
}

function contentObject(embyItem, token) {
  var content = {
    id: embyIdToUts(embyItem.Id),
    type: itemType(embyItem),
    title: embyItem.Name || "",
    description: embyItem.Overview || "",
    heroDescription: embyItem.Overview || "",
    caption: embyItem.ProductionYear ? String(embyItem.ProductionYear) : "",
    url: itemUrl(embyItem),
    duration: embyItem.RunTimeTicks ? Math.round(embyItem.RunTimeTicks / 10000000) : 0,
    releaseDate: releaseMs(embyItem),
    isAppleOriginal: false,
    seoNoIndex: false,
    playbackModes: ["Monoscopic"],
    contentAvailability: { availabilityStatus: "Available" },
    images: {
      contentImage: backdropImage(embyItem, token),
      contentImage16X9: backdropImage(embyItem, token),
      contentImageTall: posterImage(embyItem, token),
      posterArt: posterImage(embyItem, token)
    }
  };
  if (embyItem.Genres && embyItem.Genres.length) {
    content.genres = embyItem.Genres.map(function (g) {
      var slug = String(g).toLowerCase().replace(/[^a-z0-9]+/g, "");
      return { id: "umc.gnr.mov." + slug, name: g, type: "Genre",
               url: "https://tv.apple.com/us/genre/" + slug + "/umc.gnr.mov." + slug };
    });
  }
  return content;
}

/* ---------------- route handlers ---------------- */

function handleChannelCanvas() {
  return ensureAuth().then(fetchChannelShelves).then(function (shelves) {
    log("channel canvas shelves:", shelves.length);
    if (!shelves.length) return errorCanvas("媒体库为空或无权访问");
    return {
      data: {
        canvas: {
          id: "edt.cvs.funmedia",
          title: "FunMedia",
          url: "https://tv.apple.com/us/channel/funmedia/" + CHANNEL_ID,
          canvasInfo: { canvasType: "Channel", entityId: CHANNEL_ID, promptForLocation: false },
          shelves: shelves
        },
        channels: channelsDict()
      }
    };
  });
}

function handleDetail(embyId) {
  return ensureAuth().then(function (auth) {
    var uid = encodeURIComponent(auth.userId);
    return embyGet("/Users/" + uid + "/Items/" + encodeURIComponent(embyId) + "?Fields=" + ITEM_FIELDS)
      .then(function (item) {
        log("detail:", item.Type, item.Name);
        var canvasId = "uts.cvs.pp." + embyIdToUts(item.Id);
        var ch = brandObject();
        ch.id = "tvs.sbd.4000"; ch.name = "FunMedia"; ch.title = "FunMedia";
        ch.url = "https://tv.apple.com/us/channel/funmedia/tvs.sbd.4000";
        var body = {
          data: {
            badges: { hasAd: false, hasAudioDescriptions: false, hasClosedCaptions: false,
                      hasSdh: false, hasSubtitles: true, videoQuality: "HD", videoColorRange: "SDR",
                      audioTrackFormat: "Stereo" },
            canvas: {
              id: canvasId,
              url: "https://tv.apple.com/us/room/" + canvasId,
              shelves: []
            },
            content: contentObject(item, auth.token),
            contentPersonalizedInfo: { inUpNext: false, isAddToUpNextEnabled: false,
                                       isMarkAsWatchedEnabled: false, isWatched: false },
            channels: { "tvs.sbd.4000": ch }
          }
        };
        function addMarkers() {
          var sh = body.data.canvas.shelves;
          if (body.data.howToWatch && body.data.howToWatch.length)
            sh.push({ id: "uts.marker.HowToWatch", markerType: "HowToWatch" });
          sh.push({ id: "uts.marker.About", markerType: "About" });
          sh.push({ id: "uts.marker.Info", markerType: "Info" });
        }
        if (item.Type === "Series") {
          return embyGet("/Shows/" + encodeURIComponent(item.Id) + "/Episodes?UserId=" + uid +
            "&Limit=100&Fields=" + ITEM_FIELDS)
            .then(function (json) {
              var items = json.Items || [];
              if (items.length) {
                var seasons = {};
                items.forEach(function (ep) {
                  var sn = ep.ParentIndexNumber || 1;
                  var sid = embyIdToUts(item.Id) + "s" + sn;
                  if (!seasons[sid]) seasons[sid] = {
                    id: sid, seasonNumber: sn, title: "Season " + sn,
                    type: "Season", showId: embyIdToUts(item.Id),
                    images: { contentImage: backdropImage(item, auth.token),
                              contentImageTall: posterImage(item, auth.token) }
                  };
                });
                body.data.seasons = seasons;
                var first = items[0];
                body.data.smartEpisode = {
                  id: embyIdToUts(first.Id), type: "Episode",
                  title: first.Name || "", description: first.Overview || "",
                  episodeNumber: first.IndexNumber || 1,
                  fractionalEpisodeNumber: first.IndexNumber || 1,
                  isFirstEpisode: true,
                  seasonNumber: first.ParentIndexNumber || 1,
                  seasonId: embyIdToUts(item.Id) + "s" + (first.ParentIndexNumber || 1),
                  showId: embyIdToUts(item.Id), showTitle: item.Name || "",
                  url: itemUrl(first), duration: first.RunTimeTicks ? Math.round(first.RunTimeTicks / 10000000) : 0,
                  releaseDate: releaseMs(first), isAppleOriginal: false, seoNoIndex: false,
                  playbackModes: ["Monoscopic"],
                  images: { contentImage: backdropImage(first, auth.token),
                            posterArt: backdropImage(first, auth.token),
                            showPosterArt: posterImage(item, auth.token) }
                };
                var play = playableFor(auth, first);
                body.data.playables = play.playables;
                body.data.smartEpisodePlayables = play.smartPlayables;
                play.howToWatch[0].seasons = Object.keys(seasons).map(function (sid) { return { id: sid }; });
                body.data.howToWatch = play.howToWatch;
                body.data.canvas.shelves.push({ id: "uts.marker.EpisodeList", markerType: "EpisodeList" });
              }
              addMarkers();
              return body;
            })
            .catch(function (e) {
              log("episodes failed:", e.message);
              addMarkers();
              return body;
            });
        }
        return httpJSON({
          url: ARGS.EmbyServer + "/Items/" + encodeURIComponent(item.Id) +
               "/PlaybackInfo?UserId=" + uid + "&EnableDirectPlay=false&EnableDirectStream=false&EnableTranscoding=true&MaxStreamingBitrate=8000000",
          method: "POST",
          headers: { "X-Emby-Token": auth.token, "Content-Type": "application/json",
                     "Accept": "application/json" },
          body: JSON.stringify({
            DeviceProfile: {
              MaxStreamingBitrate: 8000000,
              DirectPlayProfiles: [{ Container: "mp4,m4v,mov", Type: "Video",
                                     VideoCodec: "h264,hevc", AudioCodec: "aac,ac3,eac3" }],
              TranscodingProfiles: [{ Container: "ts", Type: "Video", Protocol: "hls",
                                      VideoCodec: "h264,hevc", AudioCodec: "aac,ac3,eac3",
                                      MaxAudioChannels: "6", MinSegments: 1,
                                      BreakOnNonKeyFrames: true }],
              SubtitleProfiles: [{ Format: "vtt", Method: "Hls" }]
            },
            EnableDirectPlay: false, EnableDirectStream: false, EnableTranscoding: true
          }),
          timeout: 15
        }).then(function (res) {
          var hls = null;
          try {
            var ms = res.json && res.json.MediaSources && res.json.MediaSources[0];
            if (ms && ms.TranscodingUrl) hls = ARGS.EmbyServer + ms.TranscodingUrl;
            else if (ms) {
              hls = ARGS.EmbyServer + "/Videos/" + encodeURIComponent(item.Id) + "/master.m3u8" +
                "?MediaSourceId=" + encodeURIComponent(ms.Id || item.Id) +
                "&PlaySessionId=" + encodeURIComponent(res.json.PlaySessionId || "") +
                "&api_key=" + encodeURIComponent(auth.token) +
                "&VideoCodec=h264,hevc&AudioCodec=aac,ac3,eac3&SegmentContainer=ts" +
                "&MinSegments=1&BreakOnNonKeyFrames=true&TranscodeReasons=ContainerNotSupported";
            }
          } catch (e) { }
          var play = playableFor(auth, item, hls);
          body.data.playables = play.playables;
          body.data.howToWatch = play.howToWatch;
          body.data.smartPlayables = play.smartPlayables;
          addMarkers();
          return body;
        }).catch(function (e) {
          var play = playableFor(auth, item);
          body.data.playables = play.playables;
          body.data.howToWatch = play.howToWatch;
          body.data.smartPlayables = play.smartPlayables;
          addMarkers();
          return body;
        });
      });
  });
}

function handleEpisodes(embyShowId) {
  return ensureAuth().then(function (auth) {
    var uid = encodeURIComponent(auth.userId);
    return embyGet("/Shows/" + encodeURIComponent(embyShowId) + "/Episodes?UserId=" + uid +
      "&Limit=200&Fields=" + ITEM_FIELDS).then(function (json) {
      var items = json.Items || [];
      var seasons = {};
      var episodes = items.map(function (ep, idx) {
        var sn = ep.ParentIndexNumber || 1;
        seasons[sn] = (seasons[sn] || 0) + 1;
        return {
          id: embyIdToUts(ep.Id),
          type: "Episode",
          title: ep.Name || "",
          description: ep.Overview || "",
          episodeNumber: ep.IndexNumber || 0,
          fractionalEpisodeNumber: ep.IndexNumber || 0,
          episodeIndex: idx,
          isFirstEpisode: idx === 0,
          seasonNumber: sn,
          seasonId: embyIdToUts(embyShowId) + "s" + sn,
          showId: embyIdToUts(embyShowId),
          showTitle: ep.SeriesName || "",
          url: itemUrl(ep),
          channelId: CHANNEL_ID,
          duration: ep.RunTimeTicks ? Math.round(ep.RunTimeTicks / 10000000) : 0,
          releaseDate: releaseMs(ep),
          isAppleOriginal: false,
          seoNoIndex: false,
          playbackModes: ["Monoscopic"],
          genres: (ep.Genres || []).map(function (g) {
            var slug = String(g).toLowerCase().replace(/[^a-z0-9]+/g, "-");
            return { id: "umc.gnr.tv." + slug, name: g, type: "Genre",
                     url: "https://tv.apple.com/us/genre/" + slug + "/umc.gnr.tv." + slug };
          }),
          images: {
            contentImage: backdropImage(ep, auth.token),
            posterArt: backdropImage(ep, auth.token),
            showPosterArt: posterImage(ep, auth.token),
            shelfItemImage: posterImage(ep, auth.token)
          }
        };
      });
      var seasonSummaries = Object.keys(seasons).map(function (sn) {
        return { episodeCount: seasons[sn], id: embyIdToUts(embyShowId) + "s" + sn,
                 seasonNumber: Number(sn), title: "Season " + sn };
      });
      log("episodes:", episodes.length);
      return { data: {
        episodes: episodes,
        seasonSummaries: seasonSummaries,
        totalEpisodeCount: episodes.length,
        selectedEpisodeIndex: 0,
        episodesPlayables: {},
        episodesContentPersonalizedInfo: {},
        playables: [],
        channels: channelsDict()
      } };
    });
  });
}

function injectBrandIntoChannels(body) {
  if (!body.data) body.data = {};
  if (!body.data.channels) body.data.channels = {};
  body.data.channels[CHANNEL_ID] = brandObject();
  return body;
}

function handleConfigurations(body) {
  try {
    var tabs = body.data && body.data.applicationProps && body.data.applicationProps.tabs;
    if (Array.isArray(tabs)) {
      var group = null;
      tabs.forEach(function (t) { if (t && t.type === "ChannelsAndApps") group = t; });
      if (group) {
        if (!Array.isArray(group.subTabs)) group.subTabs = [];
        var exists = group.subTabs.some(function (t) { return t && t.target && t.target.id === CHANNEL_ID; });
        if (!exists) {
          var brand = brandObject();
          group.subTabs.push({
            type: "Brand",
            destinationType: "Target",
            canBeHiddenFromNavigation: true,
            brandType: "Channel",
            title: "FunMedia",
            isPinned: false,
            hexColor: brand.hexColor,
            images: { defaultImage: brand.images.appIcon },
            target: brand,
            universalLinks: [brand.url]
          });
          log("configurations: FunMedia sub-tab injected");
        }
      } else {
        log("configurations: no ChannelsAndApps tab, skipping (search entry still works)");
      }
    }
  } catch (e) { log("configurations inject failed:", e.message); }
  return body;
}

function handleSearch(body, term, topResultsOnly) {
  var keyword = term.trim().toLowerCase();
  var brandMatches = keyword && "funmedia".indexOf(keyword) === 0;
  return ensureAuth().then(function (auth) { return fetchSearchItems(auth, term); })
    .catch(function (e) { log("search Emby failed:", e.message); return []; })
    .then(function (items) {
      log("search term:", term, "emby results:", items.length, "brandMatch:", !!brandMatches);
      if (!items.length && !brandMatches) return body;
      injectBrandIntoChannels(body);
      if (!body.data.canvas) body.data.canvas = {};
      if (!Array.isArray(body.data.canvas.shelves)) body.data.canvas.shelves = [];
      var shelves = body.data.canvas.shelves;

      function prependToShelf(shelfId, additions) {
        var target = null;
        shelves.forEach(function (s) { if (s && s.id === shelfId) target = s; });
        if (!target) {
          target = { id: shelfId, displayType: "cardLockup", title: "Top Results", header: { title: "Top Results", supportsSeeAllView: true }, items: [] };
          shelves.unshift(target);
        }
        if (!Array.isArray(target.items)) target.items = [];
        var fresh = additions.filter(function (a) {
          return !target.items.some(function (i) { return i && i.id === a.id; });
        });
        target.items = fresh.concat(target.items);
      }

      var navigation = (brandMatches ? [brandObject()] : []).concat(items);
      if (topResultsOnly) {
        prependToShelf("uts.col.search.TR", navigation);
      } else {
        if (brandMatches) prependToShelf("uts.col.search.TR", [brandObject()]);
        if (items.length) {
          shelves.unshift({
            id: "edt.shelf.funmedia-search",
            title: "FunMedia",
            header: { title: "FunMedia" },
            displayType: "cardLockup",
            items: items
          });
        }
      }
      return body;
    });
}

function handleTopResultsShelf(body, term) {
  var keyword = term.trim().toLowerCase();
  var brandMatches = keyword && "funmedia".indexOf(keyword) === 0;
  return ensureAuth().then(function (auth) { return fetchSearchItems(auth, term); })
    .catch(function (e) { log("topResults Emby failed:", e.message); return []; })
    .then(function (items) {
      if (!items.length && !brandMatches) return body;
      injectBrandIntoChannels(body);
      if (!body.data.shelf) body.data.shelf = { id: "uts.col.search.TR", displayType: "cardLockup", items: [] };
      if (!Array.isArray(body.data.shelf.items)) body.data.shelf.items = [];
      var additions = (brandMatches ? [brandObject()] : []).concat(items).filter(function (a) {
        return !body.data.shelf.items.some(function (i) { return i && i.id === a.id; });
      });
      body.data.shelf.items = additions.concat(body.data.shelf.items);
      return body;
    });
}

/* ---------------- main ---------------- */

function parseUrl(url) {
  var m = /^https?:\/\/([^\/]+)(\/[^?#]*)?(?:\?([^#]*))?/.exec(url || "");
  if (!m) return { host: "", path: "", params: {} };
  var params = {};
  (m[3] || "").split("&").forEach(function (pair) {
    var idx = pair.indexOf("=");
    if (idx > 0) {
      var v = pair.slice(idx + 1);
      try { v = decodeURIComponent(v.replace(/\+/g, " ")); } catch (e) { /* keep */ }
      params[pair.slice(0, idx)] = v;
    }
  });
  return { host: m[1], path: m[2] || "/", params: params };
}

function donePassthrough() { $done({}); }

function doneJSON(body, overrideStatus) {
  var text = JSON.stringify(body);
  if (overrideStatus) {
    $done({ response: { status: 200, headers: { "Content-Type": "application/json" }, body: text } });
  } else {
    $done({ body: text });
  }
}

(function main() {
  var url = parseUrl($request && $request.url);
  var path = url.path;
  var isOurs = path === "/uts/v3/canvases/Channels/" + CHANNEL_ID ||
    new RegExp("^/uts/v3/(movies|shows|episodes)/" + ITEM_PREFIX).test(path);

  function failSafe(err) {
    log("error on", path, "-", err && err.message);
    if (isOurs) {
      doneJSON(errorCanvas("连接 Emby 失败: " + (err && err.message ? err.message : err)), true);
    } else {
      donePassthrough();
    }
  }

  try {
    if (url.host !== "uts-api.itunes.apple.com") { donePassthrough(); return; }

    var isRequestMode = typeof $response === "undefined" || !$response;
    if (!isRequestMode && isOurs) {
      // Channel/detail paths are mocked by the http-request script;
      // if we still see the response, leave it untouched.
      donePassthrough(); return;
    }

    if (path === "/uts/v3/canvases/Channels/" + CHANNEL_ID) {
      log("channel canvas requested v" + VERSION);
      handleChannelCanvas().then(function (body) { doneJSON(body, true); }, failSafe);
      return;
    }

    var episodesMatch = /^\/uts\/v3\/shows\/(umc\.cmc\.funmedia[A-Za-z0-9]+)\/episodes$/.exec(path);
    if (episodesMatch) {
      log("episodes requested:", path);
      handleEpisodes(utsIdToEmby(episodesMatch[1])).then(function (body) { doneJSON(body, true); }, failSafe);
      return;
    }

    var detailMatch = /^\/uts\/v3\/(movies|shows|episodes)\/(umc\.cmc\.funmedia[A-Za-z0-9]+)$/.exec(path);
    if (detailMatch) {
      log("detail requested:", path);
      handleDetail(utsIdToEmby(detailMatch[2])).then(function (body) { doneJSON(body, true); }, failSafe);
      return;
    }

    var term = (url.params.searchTerm || "").trim();
    var needsBody = path === "/uts/v3/configurations" || path === "/uts/v3/channels" ||
      (path === "/uts/v3/search" && term) ||
      (path === "/uts/v3/shelves/uts.col.search.TR" && term);
    if (!needsBody) { donePassthrough(); return; }

    var body;
    try { body = JSON.parse($response.body); } catch (e) { donePassthrough(); return; }
    if (!body || typeof body !== "object") { donePassthrough(); return; }

    if (path === "/uts/v3/configurations") { doneJSON(handleConfigurations(body)); return; }
    if (path === "/uts/v3/channels") { doneJSON(injectBrandIntoChannels(body)); return; }
    if (path === "/uts/v3/search") {
      handleSearch(body, term, url.params.topResultsOnly === "true")
        .then(function (b) { doneJSON(b); }, failSafe);
      return;
    }
    if (path === "/uts/v3/shelves/uts.col.search.TR") {
      handleTopResultsShelf(body, term).then(function (b) { doneJSON(b); }, failSafe);
      return;
    }
    donePassthrough();
  } catch (e) {
    failSafe(e);
  }
})();
