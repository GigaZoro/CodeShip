# Text generation models

Open **Settings → Providers & models → Models → Titles and background text** to choose the model for generated titles and other background text. Branch names, commit messages and pull request text follow that choice unless you set **Commit and pull request writing model**. Voice settings can override it for transcript cleanup.

Choose **Auto** in Favorites or search for it in the model picker. Before each request, the machine running the task uses its cached account usage and model availability to choose an eligible provider. If an account reports that it has reached its allowance, CodeShip can retry once on another eligible account. When the cache cannot identify a usable route, Auto reports that in the request.

By default, a coding agent handles these tasks by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

## Add a text generator

Open **Settings → Providers & models → Text generators → Add generator** (stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. Disabling or removing a generator falls back to the environment's default text generation model.

## Limitations

- **Review guides** require a coding agent that can read the checkout. Choose its model or Auto under **Settings → Providers & models → Models → Review guides**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.
