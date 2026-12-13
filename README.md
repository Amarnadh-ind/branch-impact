# Branch Impact (prototype)

Which frontend calls will this backend change break? Answered before commit, locally, with file and line. No model call.

Built for the Frigga Cloud Labs product challenge, as a proof of concept for the Branch Impact PRD. **Written with AI assistance (Claude).**

## Why

On 13 December 2026, Code0's Code Graph showed no links between the React and Express RealWorld apps, although the React app calls 19 backend endpoints. The React app builds every URL inside a wrapper around a constant base. This prototype follows such wrappers.

## Run

    npm install
    npm test                                   # reproduces the results below (needs git and network)
    node impact.js <frontend/src> <backend/src>
    node impact.js <frontend/src> <backend/src> --base HEAD     # what do my uncommitted changes break?

## Results

One Express backend with three frontends, 19 endpoints:

| Frontend | Endpoints linked | Callers found after renaming the favorite route |
|---|---|---|
| React + superagent wrapper | 19 of 19 | agent.js:56, :64 |
| Vue + two-level fetch wrapper | 19 of 19 | api.service.js:117, :120 and store/article.js:46, :52 |
| Angular HttpClient | 19 of 19 | articles.service.ts:48, :52 |

## Read the results with care

- I developed and fixed the prototype against these three frontends, so this is not a held-out accuracy figure.
- All three are versions of the same demo app and call the same API.
- It reads only Express routes and JavaScript/TypeScript. Code0 covers more languages and does far more than this.
- It detects removed and renamed routes. It does not check payloads, types or signatures.
- When a base path is added outside the call (Vue config, Angular interceptor), the link is labelled "base path assumed".
- Paths it cannot read are listed as UNKNOWN, but some indirect calls could still be missed without a warning.
