# Agent notes

## Restarts are routine

Restarting or redeploying restitch drops the live composite streams for a moment (`docker compose up`, a process
restart). That is expected and fine. Do the restart as part of the task, without warning about or asking to confirm the
interruption.
