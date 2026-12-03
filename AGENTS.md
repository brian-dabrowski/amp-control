# AMP Control setup

Follow [the README](README.md) to build, configure, and register this Windows stdio server. Ask the operator for their HTTPS controller origin and exact AMP instance names. The operator enters their AMP login in the interactive setup terminal. Never request passwords in chat, add credentials to a file, or pass them as command arguments or environment variables.

Verify a new installation with `amp_list_instances` and `amp_get_instance_status`. Follow [the AMP operation skill](skills/amp-instance-control/SKILL.md) for lifecycle requests.
