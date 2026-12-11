# Separate issue: inherited Docker healthchecks

The tracked healthcheck configuration and Dockerfiles are unchanged from remote `main`
(`296e2e6207fca277e1f48823c52d2ed22693b34e`). This is not an Admin Panel regression;
no container or infrastructure changes were made during this investigation.

The existing local `Dockerfile` has a `skip-worktree` customization that installs
Yarn. It was preserved; it does not install `curl` or change the healthchecks.

| Service                              | Configured check                         | Observed result                                                                                                                             |
| ------------------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Catalog (development and production) | `curl -f http://localhost:3000`          | The existing development container and verified production image lack `curl`. Docker cannot execute the check.                              |
| LTI validator                        | `curl -f http://localhost:4000/validate` | The existing container lacks `curl`. Additionally, `/validate` accepts POST, so this GET check would return 405 even with `curl` installed. |

Both containers' health logs report an executable-not-found error, before any
HTTP request. Runtime-native, read-only probes confirmed catalog GET `/` returns
200, LTI GET `/validate` returns 405 with `Allow: OPTIONS, POST`, and LTI OPTIONS
`/validate` returns 200. These results establish HTTP responsiveness, not successful
OIDC authentication or an external LTI launch. No validation POST was submitted.

Sources: [Compose healthchecks](../../docker-compose.yml),
[development image](../../Dockerfile), [production image](../../Dockerfile.prod),
[LTI image](../../src/lti-microservice/Dockerfile), and
[LTI route](../../src/lti-microservice/lti_tester.py).

Follow-up scope: make healthchecks executable using installed runtimes or an
explicit dependency, and select an appropriate read-only LTI probe. Installing
`curl` alone does not correct the LTI method mismatch. Avoid using validation POST
as a periodic probe because it can contact an external launch URL. Review and test
this separately from the Admin Panel commit.
