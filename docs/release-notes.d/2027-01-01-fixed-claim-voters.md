## 2027-01-01 — Clearer wording on which machine runs a task

- For tasks that run on one machine, the task badge and the machine order now say what decides: each run goes to the online machine with the most free capacity, and the order only breaks ties. They used to say that the first machine in the order runs it.
- Groundwork for critical tasks: the scheduler can now let a fixed set of machines vote on a task's runs, so a machine that is often off has no say in whether it runs. No task uses this yet.
