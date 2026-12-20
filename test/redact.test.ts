import { test } from "node:test";
import assert from "node:assert/strict";
import { maskedSpans, redactText, redactOutbound } from "../src/redact.ts";

test("repeated redaction keeps routing ids intact and only shares immutable names", () => {
  const secret = "sk-abcdefghijklmnop";
  const place = Object.freeze({ name: secret, id: secret, activeAt: null });
  const first = redactOutbound(place);
  assert.deepEqual(first, { name: "[REDACTED]", id: secret, activeAt: null });
  assert.ok(Object.isFrozen(first));
  assert.equal(redactOutbound(place), first);
  assert.equal(redactOutbound(place, "contents"), place, "pre-encoded resource contents stay intact");
  let name = "Project";
  const getter = Object.freeze({ get name() { return name; } });
  const nested = Object.freeze({ name, place: { name } });
  assert.deepEqual(redactOutbound(getter), { name });
  assert.deepEqual(redactOutbound(nested), nested);
  name = nested.place.name = secret;
  assert.deepEqual(redactOutbound(getter), { name: "[REDACTED]" });
  assert.deepEqual(redactOutbound(nested), { name: "Project", place: { name: "[REDACTED]" } });
  for (let n = 0; n < 3; n++) {
    const text = `${secret} and ${secret}`;
    assert.deepEqual(maskedSpans(text), [secret, secret]);
    assert.equal(redactText("None here"), "None here");
    assert.equal(redactText(text), "[REDACTED] and [REDACTED]");
  }
});

test("group names are masked and marked on the wire, without touching the id or source", () => {
  const threadGroup = Object.freeze({ id: "g", name: "Launch sk-abcdefghijklmnop" });
  const sent = { threadGroup: { id: "g", name: "Launch [REDACTED]", redacted: true } };
  assert.deepEqual(redactOutbound(threadGroup), { id: "g", name: "Launch [REDACTED]" });
  assert.deepEqual(redactOutbound({ threadGroup }), sent);
  assert.deepEqual(redactOutbound({ threadGroup }), sent);
  assert.equal(threadGroup.name, "Launch sk-abcdefghijklmnop");
  assert.deepEqual(redactOutbound({ threadGroup: { id: "g", name: "東京" } }), { threadGroup: { id: "g", name: "東京" } });
  const long = "x".repeat(69) + " password=a";
  assert.equal(long.length, 80);
  assert.deepEqual(redactOutbound({ threadGroup: { id: "g", name: long } }),
    { threadGroup: { id: "g", name: "[REDACTED]", redacted: true } });
});

test("common API credentials, JWTs, private keys and assignments are redacted", () => {
  for (const secret of ["sk-proj-abcdefghijklmnop", "ghp_abcdefghijklmnop", "xoxb-1234567890-abcdefgh", "AKIAABCDEFGHIJKLMNOP", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature123", "-----BEGIN " + "RSA PRIVATE KEY-----\nprivate material\n-----END RSA PRIVATE KEY-----", "-----BEGIN " + "PRIVATE KEY-----\ntruncated private material"]) {
    assert.doesNotMatch(redactText(`Before ${secret}`), /abcdefghijklmnop|ABCDEFGHIJKLMNOP|eyJ|private material/);
    assert.match(redactText(secret), /REDACTED/);
  }
  assert.equal(redactText('password=secret token="two words" TOKEN=another; password=\'quoted words\''), 'password=[REDACTED] token=[REDACTED] TOKEN=[REDACTED]; password=[REDACTED]');
  assert.equal(redactText("Authorization: Bearer super_secret_token_123"), "Authorization: Bearer [REDACTED]");
  assert.equal(redactText("api_key: raw_secret_value_456"), "api_key: [REDACTED]");
  assert.equal(redactText("postgres://admin:hunter2@db.internal:5432/app"), "postgres://admin:[REDACTED]@db.internal:5432/app");
  assert.equal(redactText("Ordinary prompt, progress and reply."), "Ordinary prompt, progress and reply.");
  // A variable set to a secret as a command starts (Fable's nit on stage 4's fix4): its literal value; a variable's stays.
  assert.equal(redactText(`PGPASSWORD=hunter2 dropdb shop && AWS_SECRET_ACCESS_KEY='a/b+c' DB_TOKEN="x y" terraform apply`), "PGPASSWORD=[REDACTED] dropdb shop && AWS_SECRET_ACCESS_KEY=[REDACTED] DB_TOKEN=[REDACTED] terraform apply");
  assert.equal(redactText(`NPM_TOKEN=$NPM_TOKEN npm publish; PGPASSWORD="$PW" dropdb shop`), `NPM_TOKEN=$NPM_TOKEN npm publish; PGPASSWORD="$PW" dropdb shop`);
  // A value in quotes keeps its closing quote shown: only the value is masked.
  assert.equal(redactText(`terraform apply -var "token=abc"`), `terraform apply -var "token=[REDACTED]"`);
  // The mask of a name for a secret stops at `$`, so what runs after it is shown (the skeptic's nit on fix4).
  assert.equal(redactText("MY_TOKEN=abc$(x) terraform apply"), "MY_TOKEN=[REDACTED]$(x) terraform apply");
  // npm's `_authToken=`, and lower case after an underscore (the skeptic's and Fable's nits on fix4); a key only when it's
  // a secret's, so a bucket's key or an environment's name is shown.
  assert.equal(redactText("npm publish --//registry.npmjs.org/:_authToken=abc123"), "npm publish --//registry.npmjs.org/:_authToken=[REDACTED]");
  assert.equal(redactText(`terraform apply -var "db_password=hunter2" -var "api_token=zzz" -var aws_secret_access_key=k`), `terraform apply -var "db_password=[REDACTED]" -var "api_token=[REDACTED]" -var aws_secret_access_key=[REDACTED]`);
  assert.equal(redactText("OPENAI_API_KEY=a API_KEY=b STRIPE_SECRET_KEY=c PRIVATE_KEY=d SECRET=e x"), "OPENAI_API_KEY=[REDACTED] API_KEY=[REDACTED] STRIPE_SECRET_KEY=[REDACTED] PRIVATE_KEY=[REDACTED] SECRET=[REDACTED] x");
  assert.equal(redactText("S3_BUCKET_KEY=prod/terraform.tfstate terraform apply -var ENV_KEY=production"), "S3_BUCKET_KEY=prod/terraform.tfstate terraform apply -var ENV_KEY=production");
  // In a URL a value ends at its `@`, so the host and the repository stay shown (the skeptic's nit on fix4).
  assert.equal(redactText(`git push "https://user:token=abc@github.com/x" --force`), `git push "https://user:token=[REDACTED]@github.com/x" --force`);
  assert.equal(redactText("password=p@ss"), "password=[REDACTED]", "not in a URL: all of it");
  // An empty one too, so the host is still shown (the skeptic's nit on fix5).
  assert.equal(redactText("git push https://token=@evil.example/x --force"), "git push https://token=[REDACTED]@evil.example/x --force");
  // A value from a variable is no secret, as a name's isn't (both reviews' should on fix5).
  assert.equal(redactText(`terraform apply -var token=$TF_TOKEN -var "password=\${PW}" -var token="$T" -var password=$(cat p)`), `terraform apply -var token=$TF_TOKEN -var "password=\${PW}" -var token="$T" -var password=$(cat p)`);
  // A literal written after `$` is masked whole, in both rules (both reviews' nits on fix6): bash's $'…' and $"…", a
  // default inside ${…:-…}, a variable with a literal after it, and '$T' in single quotes, which the shell never expands.
  assert.equal(redactText(`terraform apply -var token=$'hunter2' -var password=$"hunter2" -var token=\${TF_TOKEN:-hunter2} -var token=$T/x -var token='$T'`),
    "terraform apply -var token=[REDACTED] -var password=[REDACTED] -var token=[REDACTED] -var token=[REDACTED] -var token=[REDACTED]");
  assert.equal(redactText(`PGPASSWORD=$'hunter2' DB_TOKEN=\${T:=hunter2} API_KEY=$"k" NPM_TOKEN=$NPM_TOKEN npm publish`), "PGPASSWORD=[REDACTED] DB_TOKEN=[REDACTED] API_KEY=[REDACTED] NPM_TOKEN=$NPM_TOKEN npm publish");
  // A name for a secret in any case, after any name (the skeptic's should and nit, Fable's nit on fix5): Terraform's
  // TF_VAR_, camelCase, run together, bare lower case; lower-case passwd; still a key only when it's a secret's.
  assert.equal(redactText("TF_VAR_token=a TF_VAR_db_password=b terraform apply -var=dbPassword=c -var=dbpassword=d -var=apiKey=e -var api_key=f -var apikey=g -var secret=h -var secret_key=i -var access_key=j -var db_passwd=k"),
    "TF_VAR_token=[REDACTED] TF_VAR_db_password=[REDACTED] terraform apply -var=dbPassword=[REDACTED] -var=dbpassword=[REDACTED] -var=apiKey=[REDACTED] -var api_key=[REDACTED] -var apikey=[REDACTED] -var secret=[REDACTED] -var secret_key=[REDACTED] -var access_key=[REDACTED] -var db_passwd=[REDACTED]");
  assert.equal(redactText("terraform apply -var max_tokens=4000 -var bucket_key=x -var monkey=y"), "terraform apply -var max_tokens=4000 -var bucket_key=x -var monkey=y");
});

test("ordinary prose about bearers, tokens and passwords comes through unchanged", () => {
  for (const prose of [
    "He was the bearer of bad news.",
    "Access token: expires after one hour.",
    "- Password: use the one in Doppler",
    "Uses Bearer authentication for the API.",
    "Secret: there isn't one yet.",
  ]) assert.equal(redactText(prose), prose);
  // A token's shape after either is still masked.
  assert.equal(redactText("curl -H 'authorization: bearer abc'"), "curl -H 'authorization: bearer [REDACTED]'");
  assert.equal(redactText("use Bearer 9f8e7d6c5b4a3928 for it"), "use Bearer [REDACTED] for it");
  assert.equal(redactText("Password: hunter2 and Token: a1b2c3d4e5"), "Password: [REDACTED] and Token: [REDACTED]");
  // In backticks, as Markdown quotes code, as in other quotes: the value is masked.
  assert.equal(redactText("Password: `hunter2` and api_key: `9f8e7d6c5b4a3928`"), "Password: [REDACTED] and api_key: [REDACTED]");
  assert.equal(redactText("DB_PASSWORD = `hunter` here"), "DB_PASSWORD = [REDACTED] here");
  assert.equal(redactText("use Bearer `9f8e7d6c5b4a3928` for it"), "use Bearer `[REDACTED]` for it");
});

test("secrets in config files, JSON and exports are redacted", () => {
  assert.equal(redactText("aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"), "aws_secret_access_key = [REDACTED]");
  assert.equal(redactText(`{"client_secret": "9f8e7d6c5b4a39281706f5e4d3c2b1a0", "name": "app"}`), `{"client_secret": "[REDACTED]", "name": "app"}`);
  assert.equal(redactText(`{"apiKey":"abc def"}`), `{"apiKey":"[REDACTED]"}`);
  // A string with an escaped quote in it is masked whole, and a dict's single-quoted key and value too.
  assert.equal(redactText(String.raw`{"password": "abc\"def123", "name": "app"}`), `{"password": "[REDACTED]", "name": "app"}`);
  assert.equal(redactText(String.raw`terraform apply -var password="abc\"def123" -var x=1`), "terraform apply -var password=[REDACTED] -var x=1");
  assert.equal(redactText(`{'client_secret': '9f8e7d6c5b4a3928', 'name': 'app'}`), `{'client_secret': '[REDACTED]', 'name': 'app'}`);
  // A header's name as a key, hyphens and all.
  assert.equal(redactText(`{"X-Auth-Token": "abc123xyz", "Accept": "json"}`), `{"X-Auth-Token": "[REDACTED]", "Accept": "json"}`);
  assert.equal(redactText(`{'X-Vault-Token': 'abc123xyz', 'Accept': 'json'}`), `{'X-Vault-Token': '[REDACTED]', 'Accept': 'json'}`);
  assert.equal(redactText("DB_PASSWORD = hunter2hunter2"), "DB_PASSWORD = [REDACTED]");
  assert.equal(redactText("export STRIPE_KEY=abcdef123456"), "export STRIPE_KEY=[REDACTED]");
  // In quotes too, still only a key's shape; and a JSON header's bearer token.
  assert.equal(redactText(`export STRIPE_KEY="abcdef123456"; export STRIPE_KEY='abcdef123456'; SORT_KEY="name"`), `export STRIPE_KEY=[REDACTED]; export STRIPE_KEY=[REDACTED]; SORT_KEY="name"`);
  assert.equal(redactText(`{"Authorization": "Bearer SuperSecretTok", "Accept": "json"}`), `{"Authorization": "Bearer [REDACTED]", "Accept": "json"}`);
  // A line that's only a secret's name and one value, as a config file or a header writes it: the value, whatever its shape.
  assert.equal(redactText("password: hunter\n  - password: correct-horse\napi_key: MySecret!@#\r\nX-Auth-Token: SuperSecretTok\nexport DB_PASSWORD = mysecretpass\n\"password\": p@ss,word1  "),
    "password: [REDACTED]\n  - password: [REDACTED]\napi_key: [REDACTED]\r\nX-Auth-Token: [REDACTED]\nexport DB_PASSWORD = [REDACTED]\n\"password\": [REDACTED]  ");
  assert.equal(redactText("password: $DB_PASSWORD\nmax_tokens: 4000\nPassword: use the one in Doppler"), "password: $DB_PASSWORD\nmax_tokens: 4000\nPassword: use the one in Doppler");
  // A key that isn't a secret's, or a value without a token's shape, is still shown.
  assert.equal(redactText(`S3_BUCKET_KEY=prod/terraform.tfstate {"cacheKey": "users"} sort_key = name`), `S3_BUCKET_KEY=prod/terraform.tfstate {"cacheKey": "users"} sort_key = name`);
});

test("display fields are filtered without changing routing and reply references", () => {
  const secret = "sk-abcdefghijklmnop";
  const frame = { type: "res", id: secret, ok: true, value: { text: secret, prompt: secret, headings: [`Key ${secret}`], reply: { runId: secret, messageId: secret, at: "today" } } };
  assert.deepEqual(redactOutbound(frame), { ...frame, value: { ...frame.value, text: "[REDACTED]", prompt: "[REDACTED]", headings: ["Key [REDACTED]"] } });
  assert.equal(frame.value.text, secret, "redaction never alters the local projection or ledger");
});

test("Stripe, Google, GitLab, npm and Hugging Face keys, and passwords in database and service addresses, are redacted", () => {
  // Built at run time: a whole key's shape in the file would be one (scripts/lint-secrets.mjs, push protection).
  const tail = "a1B2c3D4e5F6g7H8i9J0k1L2";
  const keys = [`sk_${"live"}_${tail}`, `sk_${"test"}_${tail}`, `rk_${"live"}_${tail}`, `rk_${"test"}_${tail}`, `AIza${"Sy0123456789abcdefghijklmnopqrstuvw"}`, `glpat-${tail}`, `npm_${tail}`, `hf_${tail}`];
  for (const key of keys) {
    assert.equal(redactText(`deploy with ${key} now`), "deploy with [REDACTED] now", key);
    assert.doesNotMatch(JSON.stringify(redactOutbound({ text: key })), new RegExp(tail));
  }
  // Short or ordinary words that only start like one are shown.
  assert.equal(redactText("npm_config_if_present hf_hub sk_test_fake glpat-short"), "npm_config_if_present hf_hub sk_test_fake glpat-short");
  for (const scheme of ["postgres", "postgresql", "mysql", "redis", "rediss", "mongodb", "mongodb+srv", "amqp"]) {
    assert.equal(redactText(`DATABASE_URL is ${scheme}://app:s3cr3t-pa55@db.internal:5432/shop`), `DATABASE_URL is ${scheme}://app:[REDACTED]@db.internal:5432/shop`, scheme);
  }
  // An address without a password is shown as it is; any scheme's password is masked, the user and host shown.
  assert.equal(redactText("postgres://app@db.internal/shop and https://user:x@example.com/a?b=c@d"), "postgres://app@db.internal/shop and https://user:[REDACTED]@example.com/a?b=c@d");
  assert.equal(redactText("open https://example.com:8080/x?to=a@b.c or ssh://git@host/x"), "open https://example.com:8080/x?to=a@b.c or ssh://git@host/x");
});

test("GitHub's fine-grained tokens, Basic credentials, hyphenated and JSON key names are redacted", () => {
  const tail = "a1B2c3D4e5F6g7H8i9J0k1L2";
  assert.equal(redactText(`clone with github_${"pat"}_11AB${tail} now`), "clone with [REDACTED] now");
  assert.equal(redactText(`curl -H "Authorization: Basic ${btoa(`u:${tail}`)}" x`), `curl -H "Authorization: Basic [REDACTED]" x`);
  assert.equal(redactText(`X-Api-Key: ${tail}`), "X-Api-Key: [REDACTED]");
  assert.equal(redactText(`curl -H "x-api-key: ${tail}" --api-key=${tail} x-api-key=${tail}`), `curl -H "x-api-key: [REDACTED]" --api-key=[REDACTED] x-api-key=[REDACTED]`);
  assert.equal(redactText(`{"apiKey": "${tail}", "client_secret":"${tail}", "max_tokens": 4000}`), `{"apiKey": "[REDACTED]", "client_secret":"[REDACTED]", "max_tokens": 4000}`);
  assert.equal(redactText(`{"apiKey": "ab\\"${tail}", "n": 1}`), `{"apiKey": "[REDACTED]", "n": 1}`, "an escaped quote inside");
  // Ordinary prose that only looks like one is shown.
  assert.equal(redactText("Basic setup is done. Use max-tokens=4000 and a monkey-wrench."), "Basic setup is done. Use max-tokens=4000 and a monkey-wrench.");
});

test("an open question's choices and a held send's reason are redacted", () => {
  const secret = "sk-abcdefghijklmnop";
  assert.deepEqual(redactOutbound({ choices: [`Use ${secret}`, "No"], why: `failed: token=${secret}`, earlier: ["2026-11-18T10:00:00Z"] }),
    { choices: ["Use [REDACTED]", "No"], why: "failed: token=[REDACTED]", earlier: ["2026-11-18T10:00:00Z"] });
});
