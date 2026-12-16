# Dockge recovery drills

The drills used disposable containers on the Dockge host. Each drill had its own fixture, worker, SQLite volume, and credentials. The worker shared the fixture's network namespace and reached its broker over loopback. The fixture had no published port.

The evaluator injected an unavailable fixture database. The worker collected evidence and proposed the allowlisted database restart. I checked the fixture's restart count before approval, enabled actions for the drill database, and approved the action through the CLI.

## Worker stopped during verification

The fixture reported zero restarts while the action awaited approval. After approval, the broker restarted the fixture database once and the runtime stored a verification wait. I sent `SIGKILL` to the disposable worker and confirmed exit code 137. I restarted that worker against the same SQLite volume.

The replacement worker recorded 32 healthy samples from independent database, application, and original health probes. The action finished with state `verified`, the wait finished with state `satisfied`, and the incident resolved. The evaluator confirmed one restart.

## Worker stopped after the broker accepted the restart

The second drill paused the worker after the HTTP broker acknowledged the restart and before the worker could save the receipt. I sent `SIGKILL` from Docker and confirmed exit code 137. SQLite still showed the action as `dispatching`, and the fixture had already restarted once.

A fresh worker reopened the SQLite volume, acquired the job after the old lease expired, and recovered the receipt. It recorded one `dispatch_reconciled` event and 31 successful verification samples. The incident resolved with one approved and verified action attempt. The evaluator confirmed that the fixture still had exactly one restart.
