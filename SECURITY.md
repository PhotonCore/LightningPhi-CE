[![English](https://img.shields.io/badge/lang-English-blue)](SECURITY.md) [![简体中文](https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-lightgrey)](SECURITY.zh-CN.md)

# Security Policy

## Reporting a vulnerability

Please do **not** disclose security problems in a public issue. Open an issue in this repository marked confidential (or report privately through the repository administrators), and state the affected version, the steps to reproduce and the impact. We will try to reply within a reasonable time, but we do not currently commit to a specific response time.

## Scope and prerequisites

- This release is a core library and command line. The example scripts run external programs (`iverilog`, `klayout`) on your machine and write to the output directory. Run them in a container or virtual machine, not directly on a host that holds important data or credentials.
- This project does not provide a security isolation guarantee.
- The browser interface is not part of this release.

## Out of scope

- Behavior listed under known limitations.
- Attacks against an already compromised local environment.
- Problems in third-party components that you modified or connected yourself (report those to their upstream).
