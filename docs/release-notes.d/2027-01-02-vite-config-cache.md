## 2027-01-02 — Less temporary disk use from Vite+

- Repeated Vite+ commands now reuse Node’s compiled configuration instead of leaving a new cache file after each run.
