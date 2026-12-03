---
name: amp-instance-control
description: Safely inspect, start, and stop configured CubeCoders AMP application instances through the local AMP Control MCP server.
---

# AMP Instance Control

Use the `amp_control` MCP tools for AMP discovery, status, preflight, start, and stop. Do not call AMP endpoints or the private credential helper directly.

Use the exact instance names in the operator's `AMP_INSTANCE_NAMES` allowlist. The first name is the default. Use `amp_list_instances` when the target is unclear.

## Local credentials

Follow [the setup guide](../../README.md) for initial setup. Ask for the operator's HTTPS controller origin and exact instance names. The operator must enter their own AMP account credentials in the interactive Windows setup terminal. Never ask for those credentials in chat or pass them as MCP arguments, command-line arguments, or environment variables.

## Read-only operations

The following tools are read-only and may be used to answer questions, diagnose state, or prepare a requested operation:

- `amp_list_instances`
- `amp_get_instance_status`
- `amp_preflight_instance_action`
- `amp_get_operation`

Prefer fresh authoritative results. Clearly distinguish authoritative state from warnings, partial checks, or unavailable data.

`amp_prepare_stop_with_active_users` does not mutate AMP, but it records a short-lived local challenge. Use it only in the explicitly authorized active-user override flow below.

## Mutating operations

Call `amp_start_instance`, `amp_stop_instance`, or any other mutating AMP tool only when the user explicitly requests that state change or explicitly authorizes a workflow that necessarily includes it. A status question, diagnostic request, or speculative discussion is not authorization to mutate an instance.

Run a fresh preflight before a mutation. After the call, report the verified resulting state and any remaining warnings. Do not treat a timeout, transport failure, or unknown result as success, and do not blindly retry a mutation.

## Active-user safeguards

Ordinary `amp_stop_instance` never overrides active users. If active-user status is unknown, unavailable, stale, or non-authoritative, stopping is blocked.

If known active users block an ordinary stop:

1. Report the block and its impact. Do not enter the override path implicitly.
2. Wait until the user explicitly authorizes disconnecting active users.
3. Run a fresh `amp_preflight_instance_action` for the stop.
4. Call `amp_prepare_stop_with_active_users` to obtain a short-lived challenge bound to that exact instance and active-user count.
5. Present the fresh active-user result and disconnect impact for explicit confirmation.
6. Only then call `amp_stop_instance_with_active_users` with that challenge.

Never reuse a challenge, invent confirmation data, weaken the expected-user check, or fall back to another force mechanism. If the challenge is missing, expired, mismatched, rejected, or based on unknown user state, stop and report the block.

Never expose credentials, session material, internal identifiers, or raw connection details in prompts, logs, or responses.
