# Sign in to a model subscription

> [!WARNING]
> Anthropic's consumer terms limit how Claude Pro/Max sign-ins can be used in third-party and automated tools. Other providers have similar rules for their consumer plans. Open Ship is an automated service on a server, so a Subscription sign-in can break those terms, and the provider can then limit or close your account. When that risk matters to you, use an API key.

1. Set `OPEN_SHIP_SIGN_IN_KEY` to a long random secret, for example the output of `openssl rand -base64 32`. This key encrypts the sign-ins in the data folder. Keep it with your other secrets. To use a different variable, set `sign_in_key_env` in the Instance config.
2. Run the login command with the same Instance config and environment as the Instance.

   ```sh
   open-ship login anthropic --config open-ship.yml
   ```

   In release 0.4.0, a Subscription sign-in does not work on an Instance stack: `login` stores the sign-in in the data folder of the computer where it runs, and the nodes of the stack cannot read it. On an Instance stack, use an API key, or [Personal sign-ins](personal-sign-ins.md).

   | Provider | Subscription | On a server without a browser |
   |---|---|---|
   | `anthropic` | Claude Pro/Max | Choose "Copy code login", open the URL on any computer, and paste the code. |
   | `openai-codex` | ChatGPT Plus/Pro (Codex) | Choose the device code login, and enter the code at the URL it shows. |
   | `github-copilot` | GitHub Copilot | Leave the Enterprise domain blank for github.com, then enter the device code. |
   | `openrouter` | OpenRouter | Open the URL, then paste the URL that your browser was sent to. This stores an OpenRouter API key. |

   The maintainers tested Open Ship with these 4 providers. `login` also accepts the other OAuth providers of pi-ai.

3. Name the sign-in in the Instance config, and map a Model role to it. The provider of the Model role must be the provider of the sign-in.

   ```yaml
   credentials:
     claude:
       type: subscription
       provider: anthropic
   model_roles:
     lens:
       provider: anthropic
       model: claude-haiku-4-5
       credential: claude
   ```

4. Run `open-ship check-config`.

The sign-ins are in `<data_dir>/sign-ins.enc`, encrypted with AES-256-GCM. When an access token expires, Open Ship refreshes it before the next model call and writes the new token under a lock, so Runs at the same time refresh it once. The Instance does not start when the config names a Subscription sign-in and the key variable is not set, when the key cannot decrypt the file, or when no sign-in is stored for the provider. If you lose the key, delete the file and sign in again.
