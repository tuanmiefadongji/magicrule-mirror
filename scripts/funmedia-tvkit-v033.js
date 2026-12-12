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
var VERSION = "0.3.3";
var CHANNEL_ID = "tvs.sbd.funmedia";
var ITEM_PREFIX = "umc.cmc.funmedia";
var STORE_KEY = "funmedia-tvkit-auth-v1";

function notify(title, body) {
  try { $persistentStore.write(title + " " + String(body || ""), "funmedia-tvkit-debug"); } catch (e) {}
}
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

var ICON_URL = "https://developer.apple.com/assets/elements/icons/apple-tv/apple-tv-128x128.png";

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
      shelfItemImage: { url: ICON_URL, width: 1000, height: 1500, isP3: false, supportsLayeredImage: false },
      logoGlyph: { url: ICON_URL, width: 1024, height: 1024, isP3: false, supportsLayeredImage: false },
      whiteLogo: { url: ICON_URL, width: 1024, height: 1024, isP3: false, supportsLayeredImage: false }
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
    try {
      var dbg = $persistentStore.read("funmedia-tvkit-debug");
      shelves.unshift(shelf("edt.col.funmedia-debug", "DEBUG v" + VERSION + ": " + (dbg || "no-detail-yet"), [brandObject()]));
    } catch (e) {}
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
        log("detail:", item.Type, item.Name); notify("detail ok", item.Type + " " + item.Name);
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
              var episodes = (json.Items || []).map(function (ep) {
                var lock = lockupItem(ep, auth.token);
                lock.title = "S" + (ep.ParentIndexNumber || 1) + " E" + (ep.IndexNumber || "?") + " " + (ep.Name || "");
                return lock;
              });
              /* episodes shelf omitted in v0.2.1 experiment */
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
            notify("playbackinfo", "status " + res.status + " transcoding " + !!hls +
              " container " + (ms && ms.Container) + " supportsTrans " + (ms && ms.SupportsTranscoding) +
              " direct " + !!(ms && ms.DirectStreamUrl));
          } catch (e) { notify("playbackinfo error", e.message); }
          var play = playableFor(auth, item, hls);
          body.data.playables = play.playables;
          body.data.howToWatch = play.howToWatch;
          body.data.smartPlayables = play.smartPlayables;
          addMarkers();
          return body;
        }).catch(function (e) {
          notify("playbackinfo failed", e.message);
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
      var episodes = (json.Items || []).map(function (ep) {
        return {
          id: embyIdToUts(ep.Id),
          type: "Episode",
          title: ep.Name || "",
          description: ep.Overview || "",
          episodeNumber: ep.IndexNumber || 0,
          episodeIndex: (ep.IndexNumber || 1) - 1,
          seasonNumber: ep.ParentIndexNumber || 1,
          showId: embyIdToUts(embyShowId),
          url: itemUrl(ep),
          channelId: CHANNEL_ID,
          duration: ep.RunTimeTicks ? Math.round(ep.RunTimeTicks / 10000000) : undefined,
          releaseDate: ep.PremiereDate ? String(ep.PremiereDate).slice(0, 10) : undefined,
          images: {
            contentImage: backdropImage(ep, auth.token),
            posterArt: backdropImage(ep, auth.token),
            shelfItemImage: posterImage(ep, auth.token)
          }
        };
      });
      log("episodes:", episodes.length);
      return { data: { episodes: episodes, channels: channelsDict() } };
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
    notify("error " + path, err && err.message);
    if (isOurs) {
      doneJSON(errorCanvas("连接 Emby 失败: " + (err && err.message ? err.message : err)), true);
    } else {
      donePassthrough();
    }
  }

  try {
    if (/\.m3u8$/.test(path) && typeof $response !== "undefined" && $response && $response.body) {
      var token = "";
      try { token = (JSON.parse($persistentStore.read(STORE_KEY) || "{}") || {}).token || ""; } catch (e) {}
      if (!token) { donePassthrough(); return; }
      var rewritten = $response.body.split("\n").map(function (line) {
        var t = line.trim();
        if (!t || t.charAt(0) === "#") return line;
        if (/api_key=/.test(t)) return line;
        return t + (t.indexOf("?") >= 0 ? "&" : "?") + "api_key=" + encodeURIComponent(token);
      }).join("\n");
      $done({ body: rewritten });
      return;
    }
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
