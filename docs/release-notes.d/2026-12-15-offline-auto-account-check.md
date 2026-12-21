## 2026-12-15 — Auto runs that start while the machine is offline wait for the network

- When Auto cannot check the chosen account because the machine has no network, for example during a power cut that takes the router down, the run no longer fails as "The provider could not start this turn" after trying every other account. It says the network is unreachable and starts again by itself once the network is back, when "Retry threads after network errors" is on. Each account check that gets no answer now writes its reason to the server log.
