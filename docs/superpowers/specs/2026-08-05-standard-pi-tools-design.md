# Standard Pi Tools and Launch Working Directory Design

## Status

Approved in conversation on 2026-08-05.

## Goal

Users should be able to use natural language to control and query Archivist, including finding files to import and working with local files.

## Standard Pi tools

Archivist will expose all four standard Pi coding tools:

- `read`
- `bash`
- `edit`
- `write`

These tools will be available alongside Archivist's existing corpus tools.

This change will use Pi's standard tools rather than create new Archivist-specific tools for finding and reading files.

## Working directory

Archivist will capture the directory from which the `archivist` process was launched.

That launch directory will always be Archivist's working directory for:

- the initial session
- `/new`
- `/resume`
- `/fork`
- all standard Pi tools

For example:

```bash
cd ~/Documents
archivist
```

In this session, Archivist's working directory is `~/Documents`, and relative paths used by standard tools resolve from `~/Documents`.

Archivist will not change its working directory to `ARCHIVIST_HOME`.

## Archivist state

Private application state and sessions will remain stored under `ARCHIVIST_HOME`. Changing the working directory does not move Archivist's private state.

## Accepted trade-off

Standard Pi tools give the selected model broader access to local files. The user accepts this behavior for now so that Archivist can be controlled through natural language. If inappropriate file access becomes a problem later, it will be addressed separately.
