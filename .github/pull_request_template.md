<!--
When this PR's commit is deployed to the hosted server, the deploy workflow copies the sections
from "Release title" to "Verification" into the team's release record and group message, matching
each "## heading" by its text: keep the headings, replace only the text under them.
Keep those sections to conclusions an on-call engineer can act on without reading the code;
put file lists, implementation notes and logs under Changes and Testing.
The PR link and commit SHA are added by the workflow.
-->

## Release title

<!-- One sentence on what changed, used as the release record's title; no type prefix. Example: Search tools accept user_location -->



## Summary

<!-- What changed and why, most important first, at most 500 characters. No file or function names. -->

- 

## Risk level

<!--
Pick one; when unsure, pick the higher:
- Standard: routine change on the allow list (wording, styling, a config switch)
- Normal: a new feature or behaviour change
- High: a protocol or tool-schema change, or one that affects every client
- Emergency: fixes a production incident
-->



## Impact

<!-- Which tools, clients and transports are affected, and whether it is backward compatible. Example: search and broad_search, all clients; backward compatible -->



## Planned release window

<!-- YYYY-MM-DD HH:mm ~ YYYY-MM-DD HH:mm, Beijing time (UTC+8). Default: submission time to one hour later. -->



## Release operator

<!-- Who deploys this and watches it afterwards: name or GitHub account; separate several with commas -->



## Release steps

<!-- Steps, rollout share and how long to watch each step. Example: deploy the image tag → watch 30 minutes -->



## Rollback plan

<!-- Concrete enough to follow without the code. Example: redeploy the previous image tag <sha>; no data changes -->



## Verification

<!-- What to check after release. Example: call each changed tool on the hosted server; 5xx rate unchanged -->



## Changes

<!-- Optional, not copied to the release record: files, implementation details, screenshots, related issues -->



## Testing

<!-- Optional, not copied to the release record: tests run and their results -->


