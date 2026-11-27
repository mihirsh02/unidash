"""The API's routes, one module per group.

`app.main` used to hold every route, every guard and every payload model in
one 1,650-line file, beside the timers, the middleware and the wiring. This
package is that file taken apart along the lines it already drew with its own
section headings:

    system      /api/health, /api/version, /api/defaults
    session     /api/auth/* - verify, session, login, logout, password, setup
    domains     /api/domains
    servers     /api/servers - the inventory, and the per-row domain guard
    events      /api/servers/{id}/events - a network device's traps and syslog
    accounts    /api/users - roles, grants, and who may manage whom
    admin       /api/metrics, /api/config, /api/audit, /api/database, /api/performance

Each module owns a `router` and the helpers only it uses. `deps` holds what
they share: the two stores and the paths they are built from. Nothing in here
imports `app.main` - main imports these - so there is no cycle, and a module
can be exercised in a test without starting the application.

What stayed in `main.py`: configuration, the startup checks, the four
background timers, the FastAPI instance with its middleware and exception
handlers, and the `include_router` calls that put these on it. That is the
composition root, and it is the one file that is allowed to know about all of
the others.

The other routers - `agent`, `scan`, `prom`, `notify` - were already
their own modules before this package existed and stay where they are.
"""
