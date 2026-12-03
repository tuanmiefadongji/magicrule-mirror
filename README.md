# magicrule-mirror

Personal mirror of the MagicRule rule lists used by my Surge / Egern /
Shadowrocket / Quantumult X profiles.

Why: `magicrule.pages.dev` returns HTTP 404 to my devices' update path
(server-side fetches return 200), so the profiles reference this mirror
through rawstatic instead. List contents are unchanged from upstream.

- Source: https://magicrule.pages.dev/data/_shared/artifacts/
- Sync: a Muse scheduled job runs `sync-from-muse.sh` daily at about
  14:57 Asia/Shanghai. (GitHub Actions cannot be used: the upstream returns
  HTTP 404 to datacenter runners, verified 2026-12-03.) A failed fetch or
  validation leaves the last good copy in place and is reported.
- Use: `https://rawstatic.com/tuanmiefadongji/magicrule-mirror/main/rules/<file>.list`
  (fallback: `https://raw.githubusercontent.com/tuanmiefadongji/magicrule-mirror/main/rules/<file>.list`)

Rule contents belong to MagicRule and their original upstream sources;
this repository only mirrors them for availability.
