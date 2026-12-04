---
section: Changed
issue: 863
---

**A project's `.env` can no longer redirect traffic or the clock, and a gate or CI run reads none** (#863, spec decision 105): the variables a `.env` may not set now include `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR` and `TZ` (a committed `.env` could point a pull request's run at a man-in-the-middle proxy or another certificate authority). `agboss gate …` and any command run with a CI variable set in the process's own environment read no project `.env` at all: in CI the whole environment is the runner's. A person's own commands keep the day-0 `.env`.
