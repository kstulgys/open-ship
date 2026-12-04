# Sign in to a model subscription

> [!WARNING]
> Anthropic's consumer terms limit how Claude Pro/Max sign-ins can be used in third-party and automated tools. Other providers have similar rules for their consumer plans. Open Ship is an automated service on a server, so a Subscription sign-in can break those terms, and the provider can then limit or close your account. When that risk matters to you, use an API key.

1. Set `OPEN_SHIP_SIGN_IN_KEY` to a long random secret, for example the output of `openssl rand -base64 32`. This key encrypts the sign-ins. Put it in `.env` of the clone, so that the deploy gives it to the nodes, and keep it with your other secrets. To use a different variable, set `sign_in_key_env` in the Instance config.
2. Read the `RIVET_*` values of the Instance stack, as [Reach the Instance stack from your computer](../hosting.md#reach-the-instance-stack-from-your-computer) tells. Then run the login command in the clone, with the same Instance config and `.env` as the deploy:

   ```sh
   bun src/cli.ts login anthropic --config open-ship.yml
   ```

   `login` stores the sign-in in the Instance aggregate on the control plane, where every node reads it. Without `RIVET_ENDPOINT`, `login` stores nothing and names the variables it needs.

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

The sign-ins are in the Instance aggregate, encrypted with AES-256-GCM. When an access token expires, Open Ship refreshes it before the next model call and writes the new token with a revision check, so Runs on two nodes at the same time refresh it once. The Instance does not start when the config names a Subscription sign-in and the key variable is not set. `check-config` on the Instance stack exits with code 1 when the key cannot decrypt the sign-ins, or when no sign-in is stored for the provider. Keep the key: with another key, the Instance and `login` cannot open the stored sign-ins.
