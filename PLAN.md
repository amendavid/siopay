# plan.md — SioPay · Plan d'exécution v1

> Ce fichier répond au **comment** de chaque semaine. Le quoi et le pourquoi sont dans `PRD.md`.
> La structure en checkpoints et semaines est fixée — seul le découpage technique à l'intérieur est ajouté ici.
>
> **Règle :** tous les critères d'une semaine doivent être cochés avant de démarrer la semaine suivante. Idem pour les jalons.

---

## Décisions transverses (déc. 2026)

Résumé ; le détail et les règles d'application sont dans `AGENTS.md` (« Paiements : règles prouvées », « Stratégie de capture », « Base de données (Supabase) »).

- **Une session porte plusieurs tentatives** ; une nouvelle tentative n'est jamais bloquée, même si une précédente est en attente ; rouvrir ≠ réessayer ; le double paiement est **détecté et signalé, jamais empêché** (décisions d'Amen des 8 et 9 déc.).
- **Le webhook est un signal**, jamais une source de vérité : le statut vient toujours du GET authentifié (décision d'Amen du 20 sept., réaffirmée en déc.).
- **Méthode payée différente de la méthode initiée** : paiement validé par le GET authentifié (montant et devise contrôlés) ; la méthode rapportée par la passerelle est seulement affichée, jamais utilisée pour valider (décision d'Amen du 9 déc.).
- **Désactiver une méthode dans SioPay ne bloque que la capture directe** ; le widget propose ce que la passerelle affiche (décision d'Amen du 9 déc.).
- **Aucun frais calculé ni affiché par SioPay** : les frais acheteur sont ceux que la passerelle affiche elle-même (décision d'Amen du 8 déc.).
- **Tests d'intégration et migrations via les branches Supabase**, jamais sur la production (décision d'Amen du 9 déc.) ; **tout se teste en ligne, jamais en local** (décision d'Amen du 23 déc.).
- **Migrations en production** (décision d'Amen du 23 déc.) : appliquées **juste avant** la fusion, et seulement si elles sont **additives** (l'ancien code en production fonctionne sans elles).
- **Tant que production et branches n'ont pas la même version de PostgREST** (23 déc. : 14.5 / 17.2) : avant toute fusion qui touche au chemin de paiement, rejouer ses requêtes PostgREST en lecture sur la production (décision d'Amen du 23 déc. ; détail dans `AGENTS.md`).

---

## CHECKPOINT 1 — Noyau monétaire

### S1 — Fondations · repère 7 sept

**État : terminé.**

**Découpage technique accompli :**
- Scaffold Next.js 16 + TypeScript strict, App Router
- Tailwind v4 avec tokens SioPay dans `app/globals.css`
- shadcn/ui style `radix-nova`, premier composant `Button`
- Sentry configuré : `instrumentation.ts` (serveur/edge), `instrumentation-client.ts` (browser)
- DSN externalisé dans `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_AUTH_TOKEN` dans `.env.sentry-build-plugin`
- Polices : Plus Jakarta Sans (`--font-jakarta`) + Instrument Serif (`--font-instrument`)

**Critères de validation :**
- [x] Repo GitHub, Next.js + TypeScript, premier commit
- [x] Projet Supabase, connexion testée
- [x] Vercel connecté au repo, déploiement automatique
- [x] Sentry branché, erreur test remontée
- [x] Tailwind configuré avec les tokens SioPay
- [x] shadcn/ui installé
- [x] PRD.md écrit
- [x] AGENTS.md écrit, référencé depuis CLAUDE.md
- [x] plan.md généré et relu

---

### S2 — Modèle de données · repère 14 sept

**Objectif de la semaine :** schema complet en base, RLS étanche, types TypeScript générés.

**Ordre de réalisation :**

1. **Outillage Supabase** — installer `@supabase/supabase-js` et `supabase` CLI ; config locale liée au projet distant (`supabase link`) ; ajouter `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` dans `.env.local` et sur Vercel — préfixe `NEXT_PUBLIC_` nécessaire sur les deux premières, sinon `createBrowserClient()` ne peut pas les lire côté navigateur (corrigé, `AGENTS.md`).

2. **Client Supabase** — `lib/db/client.ts` : deux exports — `createServerClient()` (service role, serveur uniquement) et `createBrowserClient()` (anon key). Ne jamais exposer la service role key côté client.

3. **Migrations (ordre imposé par les dépendances FK — renuméroté intégralement lors de la relecture d'ensemble, `docs/schema-design-notes.md` Section E ; remplace toute numérotation antérieure de ce document, y compris le fichier déjà écrit `supabase/migrations/0002_customers.sql` qui doit être réécrit sous le nouveau numéro) :**
   - `0001_currencies.sql` — table `currencies` (code text primary key, name, created_at, updated_at). Définit aussi la fonction générique `set_updated_at()`, réutilisée telle quelle par toutes les migrations suivantes.
   - `0002_reserved_slugs.sql` — table `reserved_slugs` (id, value unique, created_at, updated_at) + fonction `reject_reserved_slug()`.
   - `0003_gateways.sql` — table `gateways` (code text primary key, name, logo_url, is_active, created_at, updated_at)
   - `0004_processors.sql` — table `processors` (code text primary key, name, created_at, updated_at)
   - `0005_countries.sql` — table `countries` (code text primary key, name, currency_code → `currencies`, created_at, updated_at)
   - `0006_accounts.sql` — table `accounts` (id, user_id → auth.users, currency_zone → `currencies`, display_currency → `currencies`, created_at, updated_at) + fonction `private.user_owns_account(account_id)`.
   - `0007_payment_methods.sql` — table `payment_methods` (id, name unique, processor_code → `processors`, country_code → `countries`, is_active, created_at, updated_at)
   - `0008_plans.sql` — table `plans` (id, name unique, credit_allowance, price_monthly, price_monthly_currency → `currencies`, created_at, updated_at — valeurs injectées en S15/S18)
   - `0009_account_plans.sql` — table `account_plans` (id, account_id → `accounts`, plan_id → `plans`, started_at, ended_at nullable, created_at, updated_at)
   - `0010_spaces.sql` — table `spaces` (id, account_id → `accounts`, name, slug unique, created_at, updated_at) + fonction `private.user_owns_space(space_id)`. Devient le sous-domaine public (`{slug}.siopay.io`).
   - `0011_gateway_credentials.sql` — table `gateway_credentials` (id, space_id → `spaces`, gateway → `gateways`, credentials_encrypted bytea, currency → `currencies`, is_default, status, status_updated_at, created_at, updated_at)
   - `0012_integrations.sql` — table `integrations` (id, space_id → `spaces`, provider, label, credentials_encrypted bytea, status, status_updated_at, created_at, updated_at) — comptes tiers connectés, générique (livraison + futures automatisations)
   - `0013_customers.sql` — table `customers` (id, space_id → `spaces`, email — normalisé lowercase+trim, clé de résolution d'identité, unique par `space_id` —, phone collecté mais non identifiant, created_at, updated_at)
   - `0014_offers.sql` — table `offers` (id, space_id → `spaces`, title, delivery_config jsonb, base_price_amount, base_price_currency → `currencies`, payment_mode, compare_at_price_amount, promo_price_amount, promo_active, suggested_price_amount, thumbnail_url, created_at, updated_at)
   - `0015_payment_links.sql` — table `payment_links` (id, offer_id → `offers`, space_id → `spaces` [dérivé par trigger], title, description, base_price_amount nullable, payment_mode nullable, slug unique par espace, created_at, updated_at)
   - `0016_sales_pages.sql` — table `sales_pages` (id, payment_link_id → `payment_links` unique, space_id → `spaces` [dérivé], title, slug unique par espace, template_id, content jsonb, brand_color, active_sections jsonb, created_at, updated_at) — `payment_link_id` not null : une page de vente est toujours rattachée à un lien de paiement (PRD §5), c'est la relation inverse (un lien sans page) qui est optionnelle
   - `0017_checkout_sessions.sql` — table `checkout_sessions` (id, space_id → `spaces` [dérivé], customer_id → `customers`, payment_link_id → `payment_links`, status, expires_at, closed_at, delivery_status, is_test, metadata jsonb, created_at, updated_at) — représente le parcours d'achat entier, pas une tentative isolée
   - `0018_transactions.sql` — table `transactions` (id, session_id → `checkout_sessions`, space_id → `spaces` [dérivé], external_id, gateway_credential_id nullable → `gateway_credentials`, payment_method_id nullable → `payment_methods`, processor_code nullable → `processors`, amount, currency → `currencies`, payment_status, failure_reason, created_at, updated_at) — une tentative individuelle à l'intérieur d'une session
   - `0019_deliveries.sql` — table `deliveries` (id, space_id → `spaces` [dérivé], session_id → `checkout_sessions` unique, provider, integration_id nullable → `integrations`, status, attempts, last_error, payload jsonb, delivered_at, created_at, updated_at)
   - `0020_daily_visit_counts.sql` — table `daily_visit_counts` (id, space_id → `spaces` [dérivé], payment_link_id/offer_id/sales_page_id — un seul renseigné —, visit_date, dimension_type, dimension_value, impressions, unique_visits, created_at, updated_at) — compteurs, pas un événement par visite
   - `0021_visit_dedup.sql` — table `visit_dedup` (id, space_id → `spaces` [dérivé], visitor_id, payment_link_id/offer_id/sales_page_id — un seul renseigné —, visit_date, created_at)
   - `0022_events.sql` — table `events` (id, space_id → `spaces` [fourni par le serveur, pas dérivé], customer_id nullable → `customers`, session_id nullable → `checkout_sessions`, transaction_id nullable → `transactions`, type, payload jsonb, created_at) — **pas de `page_view`**, réservée aux moments à valeur individuelle de la timeline d'achat
   - `0023_promo_codes.sql` — table `promo_codes` (id, space_id → `spaces`, code unique par espace, payment_link_id/offer_id — au plus un —, customer_id nullable, max_uses, uses_count, discount_type, discount_amount, discount_currency, discount_percentage, source, is_active, expires_at, created_at, updated_at)
   - `0024_promo_code_uses.sql` — table `promo_code_uses` (id, promo_code_id → `promo_codes`, session_id → `checkout_sessions` unique, space_id → `spaces` [dérivé], customer_id → `customers` [dérivé], discount_applied_amount, discount_applied_currency, created_at)

   - `0025_table_grants.sql` — `GRANT` explicites sur les tables : `service_role` en lecture/écriture, `authenticated` en lecture (sauf `reserved_slugs`, `gateway_credentials`, `integrations`, `visit_dedup`), `anon` en lecture sur les 6 tables de référence publiques. Ajoutée après coup : les privilèges de table manquaient sur le distant (« permission denied » même pour le service role), découvert au test RLS.

   Détail complet de chaque table (colonnes, contraintes, triggers, RLS) dans `docs/schema-design-notes.md` — cette liste ne donne que l'ordre et les colonnes principales.

4. **Chiffrement des credentials** — chiffrement au niveau applicatif avec `libsodium-wrappers` : la clé de chiffrement est une variable d'environnement serveur (`ENCRYPTION_KEY`). Les credentials ne sont jamais stockés en clair. Helpers dans `lib/crypto/encrypt.ts`. S'applique à `gateway_credentials` **et** `integrations` (même mécanisme, principe généralisé dans `AGENTS.md`).

5. **RLS** — `for select to authenticated using (...)` sur chaque table métier (jamais `for all`) : `private.user_owns_space(space_id)` pour les tables rattachées à un espace, `private.user_owns_account(account_id)` pour `spaces`/`account_plans`, comparaison directe sur `accounts`. Aucune écriture via RLS — toutes les écritures passent par le service role (Server Actions), ownership vérifié côté app avant l'appel (`AGENTS.md`, `docs/schema-design-notes.md` Section B). Tester avec deux comptes distincts.

6. **Types TypeScript** — générer avec `supabase gen types typescript --linked > lib/db/types.ts` (projet distant, pas de Supabase local via Docker dans ce projet — corrigé). À regénérer après chaque migration.

7. **Validation finale (feu vert S3)** — insérer manuellement une offre, un lien et une transaction liés via Supabase Studio avec le compte A, puis vérifier depuis le compte B (via le client anon avec session B) que la requête retourne 0 lignes.

**Modules concernés :**
```
supabase/migrations/           ← toutes les migrations SQL
lib/db/client.ts               ← clients Supabase
lib/db/types.ts                ← types générés
lib/crypto/encrypt.ts          ← chiffrement/déchiffrement credentials
.env.local                     ← nouvelles variables
```

**Critères de validation :**
- [x] Les 24 tables créées, dans l'ordre : `currencies`, `reserved_slugs`, `gateways`, `processors`, `countries`, `accounts`, `payment_methods`, `plans`, `account_plans`, `spaces`, `gateway_credentials`, `integrations`, `customers`, `offers`, `payment_links`, `sales_pages`, `checkout_sessions`, `transactions`, `deliveries`, `daily_visit_counts`, `visit_dedup`, `events`, `promo_codes`, `promo_code_uses`
- [x] Identité client résolue par email normalisé (jamais par téléphone), **par espace** : un même acheteur sur plusieurs tentatives dans le même espace = un seul `customer_id` ; deux espaces distincts d'un même compte le traitent comme deux clients séparés (choix assumé, PRD §8)
- [x] `payment_status` (sur `transactions`, par tentative) et `delivery_status` (sur `checkout_sessions`, par parcours d'achat) restent distincts — **plus sur la même table** depuis la restructuration session/tentative (`docs/schema-design-notes.md`)
- [x] `events` prêt à recevoir : `checkout_started`, `checkout_step_completed`, `payment_attempted`, `payment_succeeded`, `payment_failed` — **pas `page_view`** : le trafic de page (impressions) vit dans `daily_visit_counts`/`visit_dedup`, pas dans `events`, pour ne jamais faire exploser son volume d'écriture avec une campagne sponsorisée (`docs/schema-design-notes.md`)
- [x] Relation Offre → Lien de paiement → Page de vente (page optionnelle)
- [x] Devise de zone au niveau du compte, devise déclarée par passerelle
- [x] Aucun montant stocké sans sa devise
- [x] RLS activée sur les 24 tables, sans exception — `for select` uniquement, aucune policy d'écriture (l'ownership en écriture se vérifie côté app avant l'appel au service role, `docs/schema-design-notes.md` Section B)
- [x] RLS testée : compte A ne peut jamais lire les données du compte B (un compte avec plusieurs espaces voit ses propres espaces, c'est attendu — l'isolation est par compte/utilisateur, pas par espace)
- [~] Credentials passerelles **et intégrations** chiffrés en base — **déplacé vers S4** (voir critères S4) : incohérence trouvée le 20 sept entre cette note (qui reportait à S9/S11) et le point 2 de l'"Ordre de réalisation" S4, qui exige déjà une lecture chiffrée de `gateway_credentials` pour le premier paiement FedaPay. S4 est la première semaine où ce module est réellement nécessaire ; S9 ne fait que le réutiliser pour `integrations`.
- [x] Types TypeScript générés depuis le schéma distant (`supabase gen types typescript --linked`)
- [x] Migrations versionnées dans le repo

---

### S3 — Machine à états & idempotence · repère 21 sept

**Objectif de la semaine :** noyau de paiement spécifié, testé, CI en place.

**Ordre de réalisation :**

1. **Framework de test** — installer Vitest + `@vitest/coverage-v8`. Config dans `vitest.config.ts`. Ajouter `"test": "vitest"` dans `package.json`. CI GitHub Actions : `.github/workflows/ci.yml` qui lance `npm test` sur chaque push.

2. **Types & contrats** — `lib/payments/types.ts` : enum `TransactionStatus` (pending, processing, succeeded, failed, abandoned, refunded) *(remplacé le 20 sept : le code livré en S3 a `pending, processing, succeeded, failed, expired` — ni `abandoned` ni `refunded`, voir point 3)*, enum `FailureReason`, type `PaymentWebhookPayload`. Ces types sont le contrat de l'interface gateway — écrire les tests dessus avant le code.

3. **Deux machines à états** — `lib/payments/session-state-machine.ts` et `lib/payments/transaction-state-machine.ts` :
   - `checkout_sessions.status` : `ouverte` → `reussie` / `abandonnee` / `expiree`, avec réouverture `expiree`/`abandonnee` → `reussie` uniquement si une transaction `succeeded` arrive en retard
   - `transactions.payment_status` : `pending` → `processing` → `succeeded` / `failed` / `expired`, avec `expired` → `succeeded`/`failed` uniquement via un webhook tardif (jamais via un nouveau polling sur une transaction déjà expirée)
   - Chaque fonction retourne une erreur typée sur transition invalide, jamais d'exception silencieuse

4. **Idempotence & concurrence** — `lib/payments/idempotence.ts` :
   - Contrainte `UNIQUE` sur `transactions (gateway_credential_id, external_id)`, complétée par un index partiel pour le cas `gateway_credential_id null`
   - Fonction `upsertTransaction(payload)` : cherche d'abord par `(gateway_credential_id, external_id)`, retourne l'existant si trouvé
   - **Écriture conditionnelle (compare-and-swap)** sur `payment_status` : chaque transition s'écrit avec une clause `WHERE payment_status = $statut_attendu`. Si 0 ligne affectée, relire l'état réel et rejouer `transition()` dessus plutôt que d'écraser — protège contre un webhook et un polling qui écrivent au même moment

5. **Vérification d'authenticité par appel sortant** — `lib/payments/verify-transaction.ts` :
   - Fonction `verifyAndFetchStatus(externalId)` : n'extrait du webhook reçu que l'identifiant de référence, jamais un champ de statut. Appelle ensuite `gateway.getTransactionStatus(externalId)` — la même fonction utilisée par le polling — pour obtenir le statut réel, authentifié par les clés API du vendeur
   - Avant tout appel sortant : rejeter silencieusement (200 OK, aucune action) toute référence inconnue en base ou déjà dans un statut terminal (`succeeded`/`failed`)
   - Anti-rafale : au plus une vérification réelle par transaction par intervalle minimal configurable, même en cas de rafale de webhooks (légitimes ou forgés) sur la même référence

6. **Validation des montants** — `lib/payments/validation.ts` :
   - Vérifier que `amount` est un entier positif
   - Vérifier que `currency` est une devise connue (depuis la config, jamais une constante inline)
   - Champ inattendu ou mal typé → loguer et rejeter, jamais absorber silencieusement

7. **Route webhook** — `app/api/webhooks/[gateway]/route.ts` (placeholder) : orchestre vérification de signature *(abandonné le 20 sept : le webhook est un signal, voir PRD « Fiabilité du noyau de paiement »)* → idempotence → machine à états → insertion en base *(remplacé le 8 déc : la ligne de transaction est insérée à l'initiation, avec les deux identifiants ; le webhook ne crée jamais de ligne, il met à jour une référence connue — `AGENTS.md`, « Ordre d'initiation »)* → **émission des events `payment_succeeded`/`payment_failed`** (via `logEvent`, point 8) avec `transaction_id` systématiquement renseigné. Le code du gateway est délégué à S4.

8. **Registre de types d'événements** — `lib/analytics/events.ts` : union TypeScript `EventType` (`checkout_started`, `checkout_step_completed`, `payment_attempted`, `payment_succeeded`, `payment_failed` pour l'instant — **pas `page_view`**, retiré de `events` lors de la relecture d'ensemble, le trafic de page vit dans `daily_visit_counts`/`visit_dedup` — liste appelée à grossir au fil du plan, jamais un `check` en base, voir `docs/schema-design-notes.md`). Fonction `logEvent(type: EventType, ...)` comme point d'entrée unique pour écrire dans `events` — premier type écrit en dur dans le code (`payment_succeeded`/`payment_failed`, point 7), donc le registre se construit ici plutôt que d'être différé : tout code ultérieur qui logue un événement (S7 checkout, S8 page de vente, S9 livraison, S13 webhooks sortants, S15 automatisations) passe par cette union, jamais une chaîne libre.

**Modules concernés :**
```
lib/payments/types.ts
lib/payments/state-machine.ts             ← (remplacé le 20 sept : session-state-machine.ts + transaction-state-machine.ts)
lib/payments/idempotence.ts
lib/payments/webhook-verification.ts      ← (remplacé le 20 sept : verify-transaction.ts, pas de vérification de signature)
lib/payments/validation.ts
lib/analytics/events.ts
app/api/webhooks/[gateway]/route.ts
vitest.config.ts
.github/workflows/ci.yml
```

**Critères de validation :**
- [x] Vitest installé, CI GitHub Actions en place, `npm test` passe sur chaque push
- [x] Machine à états : transitions valides `pending → processing → succeeded / failed / abandoned / refunded` *(remplacé le 20 sept : `succeeded / failed / expired`, cf. point 3 et le critère « aucune transition vers un statut de remboursement » ci-dessous)*
- [x] Transitions invalides rejetées avec erreur typée
- [x] Idempotence par `external_id` : même payload webhook envoyé 3× = une seule transaction
- [x] Désordre géré : webhook `succeeded` reçu avant `processing` traité correctement
- [x] **Test de concurrence** : un webhook et un polling arrivant au même moment sur la même transaction ne produisent jamais de lost update
- [x] Transitions invalides rejetées sur les deux machines, y compris aucune transition vers un statut de remboursement (hors périmètre V1)
- [x] Webhook entrant : seule la référence est extraite, jamais un champ de statut du payload
- [x] Référence inconnue ou déjà terminale → rejetée sans appel sortant
- [x] Anti-rafale par transaction actif, testé avec une rafale simulée
- [x] Rate limiting sur l'endpoint webhook
- [x] Montant mal typé → détecté et logué, jamais silencieusement corrompu
- [x] `logEvent` typé (`EventType`) en place, réutilisable par les semaines suivantes
- [ ] **Test automatisé dédié** : tout event `payment_succeeded` ou `payment_failed` créé par la route webhook porte un `transaction_id` non nul — cette table alimente directement la timeline client (PRD §13, différenciateur principal), un événement de paiement sans tentative associée casserait la reconstruction de la timeline silencieusement
- [ ] Tests automatisés couvrant tous ces cas, passant en CI
- [x] Test d'intégration `upsertTransaction` concurrent (3× `Promise.all`) — volontairement hors CI : requiert un accès réseau à la base distante et un cleanup transactionnel ; même statut que les tests en argent réel de S4. À lancer manuellement via `npm run test:integration` avant chaque merge touchant `idempotence.ts`. *(remplacé le 9 déc : plus aucun test d'intégration sur la base de production ; ils tournent sur la branche Supabase de la PR, job CI `integration`, et refusent de démarrer contre la production — décision d'Amen, `AGENTS.md` « Environnements »)*

> **Note :** la décision de garder ce test hors CI sera reconsidérée si un projet Supabase de staging séparé est mis en place — pas prévu dans le plan actuel, juste une piste à retenir. *(remplacé le 9 déc : décision d'Amen — branches Supabase, une branche de prévisualisation par PR, au lieu d'un projet de staging)*

---

### S4 — Première passerelle bout en bout · repère 21 déc

**Objectif de la semaine :** un vrai paiement arrive en base via une passerelle réelle.

**Passerelle : FedaPay.** Le compte marchand est ouvert.

**Ordre de réalisation :**

1. **Interface PaymentGateway** — la source de vérité est `lib/payments/gateway.ts` (le contrat n'est pas recopié ici, pour ne jamais diverger du code). Le code métier n'importe jamais une implémentation directement : il reçoit l'interface. Pas de vérification de signature de webhook (abandonnée le 20 sept).

2. **Chiffrement des credentials** — `lib/crypto/encrypt.ts` : chiffrement au niveau applicatif avec `libsodium-wrappers`, clé de chiffrement en variable d'environnement serveur (`ENCRYPTION_KEY`), jamais en base ni versionnée. Un secret dont la forme varie selon le fournisseur (clé API simple, couple public/privé...) se stocke comme un JSON structuré multi-clés, chiffré comme un bloc unique (`bytea`) — jamais des colonnes en clair par type de clé. Ce module est réutilisé tel quel en S9 pour la table `integrations`, sans modification.

3. **Implémentation FedaPay** — `lib/payments/gateways/fedapay/` :
   - Implémenter l'interface complète
   - Adapter les codes de statut et d'erreur vers le vocabulaire interne
   - Les credentials sont lus depuis les `gateway_credentials` chiffrées, jamais depuis les variables d'environnement directement
   - Ordre d'initiation, règles du widget et de la capture directe : `AGENTS.md`, « Paiements : règles prouvées »

4. **Stratégie de capture** (décision d'Amen du 9 déc.) — `direct` / `widget` / `redirect` par couple (passerelle, méthode), en trois couches : capacités par migration, politique admin modifiable à chaud et journalisée, préférence vendeur (prévue, vide en V1). Une seule fonction décide (`resolveCaptureStrategy`) et la stratégie est figée sur chaque transaction à sa création. Détail : `AGENTS.md`, « Stratégie de capture ».

5. **Polling autonome** — `lib/payments/polling.ts` + `POST /api/cron/poll-payments`, déclenché par pg_cron + pg_net (Supabase) une fois par minute. Cadence tenue en base (`transactions.next_poll_at`, `poll_count`), pas en mémoire : N = 7 vérifications à ~1, 2, 3, 5, 10, 15 et 30 min après la création, puis `pending`/`processing` → `expired`. **Activé à la fusion de S4 dans `main`**, pas avant. Inngest le remplacera en S10 en appelant les mêmes fonctions — un changement d'exécution, pas une nouvelle conception.

6. **Registre des gateways** — `lib/payments/gateways/index.ts` : map `{ [name]: GatewayImpl }` pour que le webhook handler résolve la bonne implémentation depuis le paramètre d'URL `[gateway]`.

7. **Page de test** — `app/test-checkout` (le checkout complet vient en S7), désactivée sauf `ENABLE_TEST_CHECKOUT=1` et jamais en production : identité (e-mail, téléphone, pays), puis capture directe pour les méthodes que `resolveCaptureStrategy` met en direct, widget FedaPay sinon. Suffisante pour déclencher un vrai paiement.

8. **Flag `is_test`** — porté par `checkout_sessions` (migration 0017), pas par `transactions` : une transaction est de test parce que sa session l'est, elle en hérite via `session_id`. Les sessions avec `is_test = true` et leurs transactions sont exclues de toutes les stats et agrégations.

9. **Test en argent réel** — déclencher un paiement de faible montant, vérifier l'enregistrement en base, provoquer un échec et vérifier la `failure_reason`.

10. **Vérification Sentry** — contrôler dans le dashboard Sentry qu'aucune donnée sensible n'est loggée.

11. **Rate limiting basique** — `lib/rate-limit.ts` : compteur en mémoire par IP, appliqué sur `/api/webhooks/*`, les routes de paiement du checkout et `/c/[slug]`. Pas de dépendance externe — un `Map` avec TTL côté serveur suffit pour cette protection initiale. En S17, ce module sera remplacé par `@upstash/ratelimit` pour une protection généralisée et persistante.

**Modules concernés :**
```
lib/payments/gateway.ts                         ← interface (source de vérité)
lib/crypto/encrypt.ts                           ← chiffrement/déchiffrement credentials
lib/payments/gateways/fedapay/                  ← implémentation FedaPay
lib/payments/gateways/index.ts                  ← registre
lib/payments/checkout-payment.ts                ← initiation, réouverture, nouvelle tentative, capture directe
lib/payments/capture-strategy.ts                ← resolveCaptureStrategy
lib/payments/capture-outcome.ts                 ← classifyCaptureError
lib/payments/polling.ts                         ← polling autonome
app/api/checkout/[sessionId]/payment/           ← attempts, reopen, closed
app/api/cron/poll-payments/route.ts             ← déclenché par pg_cron
app/api/webhooks/[gateway]/route.ts             ← complété avec FedaPay
app/test-checkout/                              ← page de test temporaire (supprimée en S7)
lib/rate-limit.ts                               ← rate limiting basique (remplacé en S17)
```

**Critères de validation :**
- [ ] Abstraction `PaymentGateway` écrite (conçue pour 2+ fournisseurs)
- [ ] FedaPay implémente cette interface
- [x] `lib/crypto/encrypt.ts` écrit et testé ; credentials lus exclusivement via ce module (prouvé le 8 déc. : 14 tests, recherche brute)
- [x] Politique de capture par (passerelle, méthode) : direct / widget / redirect (9 déc. : migrations 0034-0037, tests d'intégration)
- [x] Mode de capture pilotable sans code : capacités par migration, politique admin à chaud et journalisée, bornée par les capacités, stratégie figée sur chaque transaction ; préférence vendeur prévue, vide en V1 (9 déc.)
- [ ] Ordre d'initiation : id en mémoire → appel passerelle (montant de notre base, `merchant_reference` = notre id) → ligne avec les deux identifiants ; crash testé et alerté
- [ ] Capture directe prouvée par un paiement réel de 100 FCFA sur MTN Bénin
- [ ] Widget ouvert sur la transaction créée côté serveur (`transaction.id` seul, jamais `amount`), confirmé par GET authentifié
- [ ] Un vrai paiement de 100 FCFA enregistré, session `reussie` et `closed_at` posé
- [ ] Retry réel : échec volontaire (solde insuffisant) puis réussite dans la MÊME session, deux transactions pour une session
- [x] Polling minimal en place (actif après fusion) — *22 déc. : prouvé de bout en bout sur la branche de préversion (pg_cron → préversion Vercel, 7 vérifications puis `expired` à +30 min, 115075463) ; 23 déc. : actif en production depuis 11:21 UTC (fusion `4ff0664`)*
- [ ] Flag `is_test` fonctionnel, sessions de test exclues des stats — *22 déc. : aucune statistique n'existe encore (inventaire dans `AGENTS.md`) ; la règle et la garantie (vue `live_transactions`, plan seulement) sont posées pour S12*
- [ ] Échec réel provoqué, avec `failure_reason` normalisé
- [ ] Aucune donnée sensible dans les logs (contrôle final dans Sentry) — *22 déc. : audit du code fait et prouvé par un test de parcours complet ; écart majeur corrigé (collecte Sentry par défaut) ; reste le contrôle final dans Sentry et la purge des données reçues depuis le 21 déc. 16 h 17*
- [ ] Anti-rafale sans perte de signal : un webhook freiné n'est jamais jeté, une seule revérification à la fin de la fenêtre (décision d'Amen du 22 déc.)
- [ ] Cause d'échec normalisée (`failureReason`) dans toute réponse `new_attempt_required` d'une tentative `failed` (décision d'Amen du 22 déc.)
- [ ] Rate limiting basique actif sur `/api/webhooks/*` et `/c/[slug]`
- [ ] Tentatives sœurs d'une session payée passées en `expired` sans appel sortant, y compris quand la session était déjà `reussie` ; le polling expire sans GET une tentative active d'une session `reussie` (décisions d'Amen du 21-22 déc.)
- [ ] Journal `webhook_decision` : une ligne par webhook reçu, ids seulement (décision d'Amen du 21-22 déc.)
- [ ] Route webhook : toujours 200, jamais 429 ; au-delà de 600 webhooks/min par IP, non traité (aucun GET), ligne `rate_limited`, une alerte Sentry par fenêtre, le polling prend le relais (décision d'Amen du 22 déc.)
- [ ] SioPay correct quels que soient les événements cochés par le vendeur (tous, certains, aucun, aucun webhook) ; `approved` / `declined` / `canceled` sont une recommandation, jamais une condition (décision d'Amen du 22 déc.) — limite connue et acceptée : une sœur `expired` n'est suivie que par le webhook

**Avant fusion de la PR n° 2** (même liste que dans `AGENTS.md`, tenue à jour aux deux endroits) :
- [x] `supabase/config.toml` construit depuis les réglages de **production** (lecture A4 du 23 déc.), écarts aux valeurs par défaut relus et validés par Amen le 23 déc. ; `site_url` = `https://app.siopay.io`, redirections `https://app.siopay.io/**` et `https://*-amen-nocode.vercel.app/**` (réglées en production par Amen, vérifiées en GET le 23 déc.).
- [x] Version PostgREST : production **14.5**, branches 17.2 (relevé du 23 déc.). **Aucune mise à jour proposée** pour la production (« Upgrade project » n'apparaît pas tant que Supabase ne rend pas le projet éligible) : on fusionne avec 14.5 (décision d'Amen du 23 déc.). `lib/db/types.ts` a été généré depuis la branche (`PostgrestVersion: "17.2"`, effet sur le typage seulement).
- [x] Preuve du polling sur la branche de préversion (étape 0, décision d'Amen du 22 déc.) : faite le 22 déc. — voir « Polling autonome (S4) ».
- [x] *(23 déc. : `db push --dry-run` → exactement 0038 et 0039 ; appliquées, contrôlées en SQL et par les lectures PostgREST, puis fusion `4ff0664`)* Migrations 0038 et 0039 appliquées en production **juste avant** la fusion (règle du 23 déc. : toutes deux additives — l'ancien code de production fonctionne sans elles ; aperçu `db push --dry-run` puis application, autorisation nommée) — le code fusionné lit les colonnes de 0038 et Vercel le déploie dès la fusion, alors que « Deploy to production » est OFF. 0039 installe `pg_cron` et `pg_net`, absentes de la production (extensions relevées le 23 déc. : `pgcrypto` 1.3, `uuid-ossp` 1.1, `pg_stat_statements` 1.11, `supabase_vault` 0.3.1, `plpgsql` ; branche : `supabase_vault` 0.3.2).
- [x] Requêtes PostgREST du chemin de paiement rejouées en lecture sur la production (23 déc., PostgREST 14.5) : `resolveCaptureStrategies` (par pays et par identifiants), `credentialForReference`, `pollDueAttempts`, `expireIfSessionPaid`, `loadPrice` → toutes en 200 ; seules les lectures des colonnes de 0038 échouent (`42703`), ce que 0038 corrige. À **refaire** avant la fusion si le chemin de paiement change d'ici là (règle du 23 déc.).
- [x] *(contrôlé le 23 déc., noms et environnements seulement)* Variables Vercel **Production** : `CRON_SECRET` (même valeur que le secret Vault `siopay_cron_secret` de production) et `ENCRYPTION_KEY` présentes ; `ENABLE_TEST_CHECKOUT` **absente**.
- [x] *(23 déc. : nouvelle valeur de `CRON_SECRET` générée et écrite dans Vercel (Production) et dans le Vault sans jamais être affichée ; production redéployée sur le même commit ; job `siopay-poll-payments` programmé à 11:21:39 UTC ; 21 premiers passages `succeeded`, HTTP 200, `errors` 0)* pg_cron + Vault en production : secrets nommés `siopay_cron_secret` et `siopay_app_url` (`https://app.siopay.io`, sans en-tête de contournement : domaine personnalisé non protégé), puis `cron.schedule` du polling (`POST /api/cron/poll-payments`) **juste après** la fusion, une fois le déploiement de production prêt ; preuve par `cron.job_run_details` et `net._http_response`.
- [x] Moniteur Sentry Crons `poll-payments` : désactivé (Disable) le 21 déc. — **réactivé à la main par Amen le 23 déc.**, après les premiers 200 du cron (le jeton Sentry disponible n'a que le droit `org:ci`).
- [ ] Intégration Supabase ↔ GitHub : « Deploy to production » reste **OFF** — *non lisible par l'API (23 déc.) ; seul indice : la branche `main` de Supabase n'a aucune branche git liée*.
- [x] Variables Supabase dans Vercel en « All Environments » : repassées en **Production seule** (contrôlé le 23 déc.).
- [ ] Purge dans Sentry des données personnelles reçues entre le 21 déc. 16 h 17 et le correctif de collecte (Amen).
- [ ] Migration vers les clés Supabase **publishable / secret** (à la place de `anon` / `service_role`) avant début 2027.

**Après fusion de la PR n° 2**

- [ ] Mettre la production à jour (PostgREST, Postgres) **dès que Supabase propose « Upgrade project »**, tant qu'il n'y a pas d'utilisateurs (décision d'Amen du 23 déc.).
- [x] *(23 déc. : 178 passages entre 11:22 et 14:19 UTC, tous `succeeded` et HTTP 200, `selected` 0 — aucune tentative active ni clé de passerelle en production —, aucune erreur ni avertissement dans les journaux Vercel ; check-ins du moniteur restés `in_progress` jusqu'au correctif de la PR n° 4, voir « Observabilité »)* **Preuve en production = le cron seulement** (décision d'Amen du 23 déc.) : exécutions `succeeded` et réponses HTTP 200 du polling, check-ins du moniteur Sentry `poll-payments`. Aucun paiement réel à cette fusion (page de test désactivée en production, aucun vendeur ni clé FedaPay en production) : **premier vrai paiement en production avec le checkout de S7**.
- [x] *(webhook supprimé par Amen le 30 déc. ; secret révoqué le 31 déc., sans remplaçant : on en créera un nouveau quand un essai en aura besoin)* À la clôture de la branche, après la fusion : supprimer le webhook FedaPay #12790 de la préversion et régénérer le secret de contournement Vercel (FedaPay le détient dans un en-tête de ce webhook).
- [x] *(vérifié dans Sentry le 23 déc. : moniteur `poll-payments` en « ok », check-ins verts chaque minute depuis le correctif, aucune issue ouverte, ancien environnement « production » supprimé)* Vérifier dans Sentry que les check-ins de production de `poll-payments` passent **« ok »** depuis le déploiement du correctif (PR n° 4, `8ba1e5d`, 23 déc. 14:16 UTC) ; environnement Sentry : `vercel-production` (nom conservé) ; l'ancien environnement « production » du moniteur est supprimé par Amen.
- [ ] **Envoi des alertes Sentry des routes** (risque relevé le 23 déc.) : sous Turbopack, le SDK n'envoie pas sa file après la réponse d'une route ; un `captureException` / `captureMessage` **attrapé** dans une route (webhook : `rate_limited`, revérification différée… ; checkout) peut donc être perdu sur Vercel. Les erreurs **non attrapées** passent par `onRequestError`, qui, lui, envoie (preuve du 22 déc. avec la route d'exemple). À traiter avant S7 : même correctif (`Sentry.flush` borné) ou envoi commun après réponse.
- [ ] Webhook FedaPay de production (`https://app.siopay.io/api/webhooks/fedapay`, sans contournement, en plus des webhooks existants) : **reporté au premier vendeur réel** (décision d'Amen du 23 déc.).
- Nettoyage des lignes d'audit de test laissées en production avant le 9 déc. : **refusé pour l'instant** (décision d'Amen du 23 déc.).

---

### S5 — Seconde passerelle & normalisation · repère 28 déc

**Objectif de la semaine :** le noyau est agnostique passerelle, deux implémentations prouvées.

**Passerelle : FeexPay**, prioritaire. Ordre de repli (décision d'Amen du 19 déc.) : **FeexPay → PayDunya → FedaPay + passerelle factice de contrat**. PayDunya avait été écarté le 8 déc. (instabilité, coupure d'API sans préavis, liste blanche d'IP incompatible avec un hébergement à IP dynamique) ; son support a depuis levé l'obligation d'IP fixe, il redevient donc le repli, soumis à la même grille de qualification. **Décision d'Amen du 31 déc. : PayDunya intègre la V1**, en plus de FeexPay (Bénin, Togo, Côte d'Ivoire, Sénégal ; voir `AGENTS.md`).

**Ordre de réalisation :**

1. **Qualification de FeexPay, AVANT toute ligne de code** (contre l'API réelle, aucune hypothèse de documentation) :
   - appels API acceptés depuis un serveur sans IP fixe ;
   - GET authentifié du statut d'une transaction ;
   - référence marchande fournie par nous et retrouvable ;
   - capacités de capture de chaque méthode documentées (`direct` / `widget` / `redirect`), pour les inscrire par migration ;
   - support qui répond à une question technique concrète.

   **Si FeexPay échoue à la qualification** (décision d'Amen du 19 déc.) : PayDunya devient la 2e passerelle, qualifiée par la **même grille**, dont un vrai appel API depuis Vercel, sans démarche préalable (pas de déclaration d'IP). **Dernier recours seulement** (repli décidé par Amen le 8 déc., rétrogradé le 19 déc.) : V1 avec FedaPay seule, et abstraction prouvée par une passerelle factice de contrat (implémentation de test de `PaymentGateway`, exercée par les mêmes tests que FedaPay).

2. **Implémentation de la passerelle qualifiée** (FeexPay, ou PayDunya en repli) — `lib/payments/gateways/<passerelle>/` : même interface. Le noyau n'est étendu que de façon **générique** (méthode 2, déclarée en données ; décision d'Amen du 24 déc.) : une modification du noyau propre à une passerelle reste un signal d'alarme. Le Direct de FeexPay est fusionné. Suite (décision d'Amen du 31 déc.) : **tranche 1 = PayDunya complet**, avec la brique de redirection ; **tranche 2 = redirections de FeexPay** (Wave et Orange au Sénégal et en Côte d'Ivoire, Moov Côte d'Ivoire, Yas Sénégal ; toutes actives par défaut, décision d'Amen du 28 déc.), qui ne conditionne pas le Jalon 1. Le Burkina n'est pas dans la V1.

3. **Normalisation unifiée des `failure_reason`** — `lib/payments/failure-reasons.ts` : chaque gateway expose une table de mapping `{ [rawCode]: FailureReason }`. La normalisation est testée indépendamment.

4. **Mapping des statuts** — vérifier que les statuts renvoyés par les deux gateways se mappent tous vers `pending | processing | succeeded | failed | expired`. Documenter les codes bruts dans un commentaire dans chaque implémentation.

5. **Fixtures de test** — capturer des réponses réelles (succès + chaque type d'échec) pour FedaPay et la 2e passerelle et les stocker dans `tests/fixtures/fedapay/` et `tests/fixtures/<passerelle>/`. Ces fixtures alimentent les tests sans rejouer de vrais paiements.

6. **Tests CI** — tests des deux adapters avec fixtures, tests du mapping `failure_reason` sur les deux gateways, passant en CI.

**Modules concernés :**
```
lib/payments/gateways/<passerelle>/      ← feexpay, paydunya
lib/payments/payment-links.ts            ← liens de redirection (31 déc.)
lib/payments/failure-reasons.ts
tests/fixtures/fedapay/
tests/fixtures/<passerelle>/
```

**Critères de validation :**
- [ ] **Qualification de FeexPay réussie avant tout code** : serveur sans IP fixe accepté, GET authentifié du statut, référence marchande fournie par nous, capacités de capture de chaque méthode documentées, support qui répond à une question technique concrète — sinon PayDunya, qualifié par la même grille (dont un vrai appel API depuis Vercel) ; en dernier recours seulement, FedaPay + passerelle factice de contrat
- [ ] FeexPay implémente `PaymentGateway` ; le noyau n'est étendu que de façon générique (méthode 2, déclarée en données), FedaPay inchangé, non-régression prouvée (critère reformulé, décision d'Amen du 24 déc.)
- [x] Un paiement réel testé sur cette passerelle *(29 déc. : FeexPay, 100 F en MTN Bénin, référence `83e36161-811e-46c4-bb07-c0701f0872d1`, `succeeded` 12 s après l'appel, session `reussie`, conclu par la vérification de la page ouverte)*
- [x] Essais réels du Direct en préversion, chacun décrit et autorisé par Amen avant lancement (décision du 24 déc.), MTN Bénin : 100 F payé ; 100 F refusé sur le téléphone ; solde insuffisant (500 000 F, pour observer le code `LOW_BALANCE…`) ; nouvelle tentative dans la même session après un échec ; webhook (URL de la préversion mise par Amen dans le menu Webhook de FeexPay, à la demande) *(29 déc., faits : 100 F payé ; 100 F refusé sur le téléphone, `failed` 4 min 13 après la demande, code `COULD_NOT_PERFORM_TRANSACTION` ; nouvelle tentative dans la même session, payée 13 s après, session `reussie`. solde insuffisant à 500 000 F, `failed` en 12 s sans demande sur le téléphone, code `LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED`, refait après la décision du même jour : `insufficient_balance` enregistré en base, référence `d0294cde-8034-48ec-86dc-d4b8ee4a7e0d`. Webhook : page et onglet fermés, le webhook a conclu seul, `status_written`, `succeeded` 14 s après l'appel, référence `a4557c17-63fd-45e0-8694-faf6888188ff` ; un premier, arrivé 0,7 s après la conclusion de la page, a été ignoré, `ignored_terminal`. Cron de la branche arrêté à la fin des essais)*
- [x] Essai réel FedaPay en préversion (décision d'Amen du 28 déc.) : 100 F en MTN Bénin, pour prouver la non-régression du noyau modifié ; décrit et autorisé avant lancement *(29 déc. : transaction FedaPay 115216386, capture directe, `succeeded` 16 s après la création, session `reussie`, une seule tentative ; conclu par la vérification de la page ouverte (GET authentifié toutes les 5 s), ni par le polling (`poll_count` 0) ni par un webhook)*
- [x] Polling FeexPay prouvé sur la branche, recherche par `callback_info` comprise (décision d'Amen du 28 déc.) : pg_cron et secrets Vault de la branche préparés comme pour S4, sans jamais afficher de secret *(29 déc., en partie : le cron a cherché une tentative sans référence — 401 tant que la clé était fausse, puis rien trouvé —, et l'a expirée après le paiement de sa session, `attempt_expired_without_reference` ; puis prouvé en entier : référence effacée à la main en préversion sur une tentative en attente, page fermée, le cron de 21:21 UTC a retrouvé la même référence, `20b7d302-f748-4700-bc8d-c90b72280062`, par `callback_info` et conclu `succeeded`, session `reussie`)*
- [ ] Corrections après la relecture de Codex du commit `1409ed7` (décisions d'Amen du 29 déc.) : double paiement jamais perdu, course refus / référence, diagnostic sans texte libre, empreinte des références de webhook inconnues, lectures FeexPay en HTTP 200 exact, migration 0043 *(codées et testées le 30 déc., 0043 appliquée sur la branche de préversion seulement ; relecture par Codex à faire avant les migrations de production et la fusion)*
- [x] Décisions d'Amen du 30 déc. : empreinte des références inconnues calculée avec une sous-clé HKDF ; tentative de méthode 2 en `failed` sans référence → `succeeded` (payé) ou `processing` (en attente) sur preuve d'un GET avec les 4 contrôles *(codées et testées le 30 déc., sans migration ; relecture par Codex à faire)*
- [x] Corrections après la deuxième relecture de Codex (commit `09b2d64`, décisions d'Amen du 30 déc.) : succès prouvé jamais perdu ni expiré, garde-fou « déjà payé » avant toute demande, valeurs inconnues en code ou en empreinte *(codées et testées le 30 déc., sans migration ; relecture par Codex à faire)*
- [x] Corrections après la troisième relecture de Codex (commit `bac6350`, décisions d'Amen du 31 déc.) : protection en mémoire supprimée, GET avant d'expirer une tentative sœur, tentatives `failed` sans référence recherchées avant toute nouvelle demande (« vérification en cours »), jamais de décision sur un GET plus ancien *(codées et testées le 31 déc. avec deux instances sur la vraie base, sans migration)*
- [x] Corrections après la quatrième relecture de Codex (commit `3707a07`, décisions d'Amen du 31 déc.) : statut inconnu → `processing`, recherche « payé » valant preuve malgré une recherche concurrente, paiement non conforme jamais expiré avant le dernier contrôle ; seconde vérification dépassée : acceptée, non corrigée *(codées et testées le 31 déc. sur la vraie base, sans migration ; relecture par Codex à faire)*
- [ ] *(à faire avant toute réutilisation dans le tableau de bord vendeur)* **Changement de passerelle par défaut non atomique** (relevé par Codex, noté le 29 déc. à la demande d'Amen) : la page de test (`lib/checkout/test-gateway-keys.ts`) retire l'ancienne passerelle par défaut puis enregistre la nouvelle en deux écritures ; un échec entre les deux laisse l'espace sans passerelle par défaut. À faire en une seule transaction (fonction SQL)
- [x] Deux essais réels sur le commit fusionné (`486c570`, 31 déc., préversion, MTN Bénin, 100 F chacun) : FeexPay `a5a64a53-492b-464f-a01f-a1f4729a4d39`, onglet fermé, sans webhook, conclu par le cron 120 s après l'appel ; FedaPay `115239385`, page ouverte, `succeeded` en 14,6 s
- [x] **PR n° 5 fusionnée le 31 déc. à 11:09:33 UTC** (`acfe2f6`, autorisation nommée d'Amen) : migrations 0040 à 0043 appliquées en production de 11:01:33 à 11:01:34 UTC, juste avant la fusion ; lectures du chemin de paiement rejouées sur la production : 44 sur 49 en HTTP 200 avant (5 échecs dus aux migrations manquantes), 49 sur 49 après ; ancien code et son cron vérifiés sur le nouveau schéma avant la fusion ; production vérifiée : déploiement prêt à 11:10:31 UTC, 6 passages du cron sur 6 en HTTP 200 sans erreur (11:11 à 11:16), moniteur `poll-payments` « ok », aucune nouvelle issue Sentry, `/test-checkout` en 404 (vérifié par Amen)
- [x] *(31 déc. : branche Supabase, 5 variables Vercel et branche git supprimées, secret de contournement révoqué sans remplaçant ; webhook FeexPay supprimé par Amen le 30 déc.)* À la fusion de la PR n° 5 : supprimer la branche Supabase `feat/s5-feexpay-direct` (créée à la main le 28 déc., facturée à l'heure ; décision d'Amen du 28 déc.) et les variables Vercel limitées à cette branche git ; retirer du menu Webhook de FeexPay l'adresse de la préversion (elle contient le secret de contournement Vercel, à régénérer)
- **Après la fusion de la PR n° 5** (liste notée le 31 déc. à la demande d'Amen, rien de codé) :
  - [ ] test d'intégration du parcours `failed` → statut inconnu → `processing` → polling → `succeeded` ;
  - [ ] message « Vérification en cours » trompeur quand les clés du vendeur sont refusées ;
  - [ ] session restée `ouverte` après l'échec de sa mise à jour ;
  - [ ] filtrage des noms de champs dans `gateway-journal.ts` et de la devise rapportée dans `fedapay/index.ts` ;
  - [ ] figer la version de la CLI Supabase dans la CI ;
  - [ ] localisation approximative (ville, pays) enregistrée par Sentry sur les erreurs navigateur, à couper avant le vrai checkout.
- [x] Qualification de PayDunya contre l'API réelle (31 déc.) : trois paiements de 200 F, faits et reste à prouver dans `AGENTS.md`
- [x] PayDunya implémente `PaymentGateway`, avec la brique de redirection ; changements du noyau limités à la liste approuvée par Amen le 31 déc. ; FedaPay et FeexPay inchangés (tests)
- [ ] Migration 0044 appliquée en production juste avant la fusion (additive ; autorisation nommée)
- [ ] Essais réels PayDunya en préversion, chacun décrit et autorisé avant lancement : Wave Sénégal conclu par le webhook seul ; Orange Sénégal sur mobile conclu par le polling ; page hébergée ; abandon puis nouvelle tentative ; clés fausses ; non-régression FedaPay et FeexPay
- [ ] À la clôture de la branche : révoquer le secret de contournement Vercel créé le 31 déc.
- [ ] *(tranche 2, ne conditionne pas le Jalon 1)* Redirection de méthode, FeexPay : Wave et Orange (Sénégal, Côte d'Ivoire), Moov Côte d'Ivoire et Yas Sénégal inscrites et actives ; architecture prouvée par de vrais paiements sur quelques-unes
- [ ] Mapping des statuts unifié entre les deux gateways
- [ ] `failure_reason` normalisé sur les deux : `insufficient_balance`, `operator_timeout`, `user_cancelled`, `invalid_number`, `unknown`
- [ ] Le code métier ne sait pas quelle passerelle est utilisée
- [ ] Tests des deux intégrations passant en CI avec fixtures réelles
- [ ] **Couverture XAF (Congo Brazzaville, Cameroun…) évaluée comme critère de choix de la passerelle**, sans engagement de scope V1 (décision d'Amen du 8 déc.)

---

## ✅ JALON 1 · repère 28 décembre

> **Condition de passage :** tous les critères de S1 à S5 cochés, **S5 pour le Direct seulement** : la redirection de méthode (tranche 2) ne conditionne pas ce jalon (décision d'Amen du 24 déc.).

- [ ] Un paiement réel arrive en base
- [ ] Sans double-comptage même en cas de rejeu
- [ ] Avec sa cause d'échec normalisée
- [ ] Sur deux passerelles réelles interchangeables (FedaPay, FeexPay, puis PayDunya) ; en dernier recours seulement, FedaPay + passerelle factice de contrat

---

## CHECKPOINT 2 — Vendable

### S6 — Offres & livrables fichier · repère 4 jan

**Objectif de la semaine :** un vendeur peut créer une offre et livrer automatiquement un fichier.

**Ordre de réalisation :**

1. **Authentification vendeur** — Supabase Auth : page de connexion (`app/(auth)/login/page.tsx`), middleware Next.js (`middleware.ts`) pour protéger `/(dashboard)/*`, callback OAuth si nécessaire.

2. **Layout dashboard** — `app/(dashboard)/layout.tsx` : navigation latérale, vérification de session, redirection si non authentifié.

3. **CRUD offres** — `app/(dashboard)/offers/` : liste, création, édition, suppression. Server Actions dans `lib/actions/offers.ts`. Validation des inputs avec Zod.

4. **Cloudflare R2** — client R2 dans `lib/storage/r2.ts` via `@aws-sdk/client-s3` (API S3-compatible). Variables : `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_PUBLIC_URL`. Client serveur uniquement.

5. **Upload de fichier** — le client demande une presigned PUT URL (Server Action) → upload direct depuis le navigateur vers R2 → confirmation en base. Jamais de fichier transitant par le serveur Next.js.

6. **Lien de téléchargement signé** — à la livraison, générer une presigned GET URL avec expiration (72h) liée à l'email de l'acheteur. La vérification email → objet se fait côté serveur avant de servir le lien.

7. **Déclenchement de la livraison** — au `payment_succeeded`, appeler `lib/deliveries/file.ts` qui génère le lien signé et le stocke en base. Le lien est affiché sur la page de confirmation (étape 4 du checkout). Pas d'envoi email en S6 — l'email de livraison est ajouté en S14 avec SES.

8. **Mise à jour `delivery_status`** — `succeeded` à la livraison, `failed` si erreur.

**Modules concernés :**
```
app/(auth)/login/page.tsx
middleware.ts
app/(dashboard)/layout.tsx
app/(dashboard)/offers/
lib/actions/offers.ts
lib/storage/r2.ts
lib/deliveries/file.ts
```

**Critères de validation :**
- [ ] Authentification vendeur fonctionnelle, routes dashboard protégées
- [ ] CRUD offres complet (liste, création, édition, suppression)
- [ ] Bucket Cloudflare R2 configuré
- [ ] Upload de fichier fonctionnel (presigned PUT, pas de transit serveur)
- [ ] Lien de téléchargement signé et expirant (72h), lié à l'email de l'acheteur
- [ ] Un lien partagé ne fonctionne pas pour un autre email
- [ ] `delivery_status` mis à jour à la livraison

---

### S7 — Checkout & liens de paiement · repère 11 jan

**Objectif de la semaine :** un acheteur peut payer depuis un lien partagé.

**Ordre de réalisation :**

1. **CRUD liens de paiement** — `app/(dashboard)/payment-links/` + `lib/actions/payment-links.ts`. Un lien hérite des données de son offre parente mais peut les surcharger.

2. **Route checkout publique** — `app/c/[slug]/page.tsx`. Pas de middleware d'auth sur cette route. Comptabilise la visite dans `daily_visit_counts`/`visit_dedup` (`payment_link_id`) au chargement — même mécanisme que la page de vente (S8), pas un event.

3. **Étapes du checkout (4 étapes) :**
   - Étape 1 — Résumé : titre, description, montant avec devise, mention paiement direct au vendeur
   - Étape 2 — Identité acheteur : téléphone (obligatoire), email (conditionnel selon livraison), résolution `customer_id`
   - Étape 3 — Paiement : capture directe, widget de la passerelle ou redirection, selon `resolveCaptureStrategy` (décision d'Amen du 9 déc.)
   - Étape 4 — Confirmation : statut du paiement, prochaine étape

4. **Tracking événements** — `checkout_started` à l'étape 1 ; `checkout_step_completed` avec numéro d'étape à chaque progression.

5. **Détection d'abandon** (décision d'Amen du 19 déc.) — l'abandon se détecte sur la **session**, jamais sur la tentative. C'est un statut marketing plus que technique : il dit au vendeur que le client, après une ou plusieurs tentatives dans une même session, a fini par renoncer à l'achat (`checkout_sessions.status = abandonnee`). Une tentative, elle, expire simplement (`expired`, point de vue de la passerelle, polling S4). **Règle exacte de détection à décider avec Amen au début de S7.**

6. **Design** — `tabular-nums` sur tous les montants (`data-amount` ou classe `.tabular`), `font-sans` pour l'interface, `font-serif` pour le titre du produit et le montant total.

7. **Test mobile** — tester sur un vrai appareil bas de gamme avec connexion 3G simulée avant de valider.

**Modules concernés :**
```
app/(dashboard)/payment-links/
lib/actions/payment-links.ts
app/c/[slug]/page.tsx
app/c/[slug]/steps/
lib/checkout/session.ts
components/checkout/
```

**Critères de validation :**
- [ ] CRUD liens de paiement (titre, description, prix propres au lien)
- [ ] Checkout 4 étapes fonctionnel sur mobile
- [ ] Design conforme au design system, `tabular-nums` sur tous les montants
- [ ] `checkout_started` et `checkout_step_completed` loggés correctement
- [ ] Abandon détecté sur la session (règle décidée avec Amen en début de S7) et enregistré avec l'étape d'abandon
- [ ] Testé sur mobile bas de gamme, connexion lente
- [ ] Message sur le checkout indiquant que le montant débité peut différer du prix affiché (frais de passerelle) ; aucun calcul ni affichage de pourcentage (décision d'Amen du 8 déc.)
- [ ] Message d'échec explicite par cause : `insufficient_balance` (« solde insuffisant ou plafond atteint », décision d'Amen du 29 déc.), `operator_timeout`, `user_cancelled`, `invalid_number`, et un message générique pour `unknown` — le message actuel « La demande précédente n'a pas abouti » est trop vague (demande d'Amen du 22 déc.)
- [ ] Erreurs Sentry côté navigateur du checkout : activer `tunnelRoute` de `@sentry/nextjs` pour qu'elles passent malgré les bloqueurs de publicités des acheteurs (constaté le 22 déc. sur la page d'exemple Sentry)

---

### S8 — Page de vente · repère 18 jan

**Objectif de la semaine :** un vendeur peut créer une page de vente sans toucher au CSS.

**Ordre de réalisation :**

1. **Schéma de contenu** — `lib/sales-pages/schema.ts` : type `SalesPageContent` (hero_title, hero_subtitle, description, images[], sections : FAQ[], testimonials[], guarantee). Stocké en JSONB dans `sales_pages.content`.

2. **Registre de templates** — `lib/sales-pages/templates/index.ts` : map `{ [template_id]: TemplateComponent }`. Chaque template est un Server Component qui reçoit `SalesPageContent` + `brand_color` + `active_sections`.

3. **Template #1** — `lib/sales-pages/templates/default.tsx` : structure complète (hero, description, CTA, sections toggleables). Seul template obligatoire en S8.

4. **Route publique de la page de vente** — `app/sales/[slug]/page.tsx`, résolue sous le sous-domaine de l'espace (`{space_slug}.siopay.io/sales/{slug}`) : récupère la page liée au slug **dans l'espace résolu depuis le sous-domaine**, rend le template, **incrémente `daily_visit_counts` + `visit_dedup`** (pas un `page_view` dans `events` — retiré, voir `docs/schema-design-notes.md`) : lit le `visitor_id` du cookie (le poser s'il est absent), upsert `visit_dedup(visitor_id, sales_page_id, aujourd'hui)`, incrémente `impressions` toujours et `unique_visits` seulement si la ligne `visit_dedup` vient d'être créée. Anciennement `app/p/[slug]/page.tsx` avec un slug unique globalement — corrigé pour refléter la décision prise sur `sales_pages.slug` (unique par espace, docs/schema-design-notes.md).

5. **Éditeur dans le dashboard** — `app/(dashboard)/payment-links/[id]/page/page.tsx` : formulaire de saisie du contenu, color picker pour `brand_color`, toggles pour les sections. Server Action de sauvegarde.

6. **Validation architecturale** — après S8, ajouter un template #2 factice et mesurer l'effort. Si la création du template #2 ne nécessite que de créer `templates/[nom].tsx` et de l'enregistrer dans la map, le critère est validé.

**Modules concernés :**
```
lib/sales-pages/schema.ts
lib/sales-pages/templates/index.ts
lib/sales-pages/templates/default.tsx
app/sales/[slug]/page.tsx
app/(dashboard)/payment-links/[id]/page/page.tsx
lib/actions/sales-pages.ts
```

**Critères de validation :**
- [ ] Schéma de contenu défini (titre, sous-titre, description, prix, images, sections)
- [ ] 1 design complet implémenté et rendu en production
- [ ] Champs texte éditables dans le dashboard
- [ ] Couleur de marque configurable par vendeur
- [ ] Sections activables en toggle : FAQ, témoignages, garantie
- [ ] Ordre des sections fixe — pas de réorganisation
- [ ] Visite comptabilisée dans `daily_visit_counts` (impressions + unique) à chaque chargement de la page de vente, jamais dans `events`
- [ ] Validation architecturale : ajouter un 2e design coûte moins d'un jour

---

### S9 — Livraison plateformes tierces · repère 25 jan

**Objectif de la semaine :** livraison automatique sur Systeme.io et Skool, retry durable via Inngest.

**Ordre de réalisation :**

1. **Installation Inngest** — `npm install inngest`. Client dans `inngest/client.ts` : `new Inngest({ id: 'siopay' })`. Route handler dans `app/api/inngest/route.ts`. Variables : `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`.

2. **Interface DeliveryProvider** — `lib/deliveries/provider.ts` :
   ```ts
   interface DeliveryProvider {
     name: string
     deliver(params: DeliveryParams): Promise<DeliveryResult>
   }
   ```

3. **Chiffrement credentials tiers** — table `integrations` (générique — comptes tiers connectés, pas propre à la livraison : réutilisée plus tard par le moteur d'automatisation pour ses propres actions, ex. ajouter un tag Systeme.io après des relances infructueuses) avec `credentials_encrypted`. Anciennement nommée `platform_credentials` dans cette version du plan — corrigé pour refléter sa portée élargie (`docs/schema-design-notes.md`). Helpers réutilisés depuis `lib/crypto/encrypt.ts`.

4. **Deux intégrations** — `lib/deliveries/providers/systeme-io/index.ts` et `lib/deliveries/providers/skool/index.ts` : appel à l'API de chaque plateforme pour inscrire l'acheteur ou lui donner accès.

5. **Retry livraison via Inngest** — `inngest/functions/delivery-retry.ts` : `step.run` pour chaque tentative, backoff 1min / 5min / 15min, abandon après 3 échecs. Pas de module intermédiaire jetable — Inngest est la solution définitive dès S9.

6. **Alerte vendeur** — après 3 échecs, créer un event `delivery_failed_persistent`. L'alerte email viendra en S14.

7. **`delivery_status` visible** — dans la fiche de vente du dashboard, afficher `payment_status` et `delivery_status` côte à côte.

8. **Tests** — mocker les API des plateformes, tester : succès, échec ponctuel récupéré, échec persistant.

**Modules concernés :**
```
inngest/client.ts                              ← client Inngest (installé ici)
inngest/functions/delivery-retry.ts           ← retry livraison via Inngest
app/api/inngest/route.ts                       ← route handler Inngest
lib/deliveries/provider.ts
lib/deliveries/providers/systeme-io/index.ts
lib/deliveries/providers/skool/index.ts
lib/crypto/encrypt.ts                          ← réutilisé
```

**Critères de validation :**
- [ ] Inngest installé, client et route handler en place
- [ ] Interface `DeliveryProvider` abstraite
- [ ] Intégration Systeme.io fonctionnelle
- [ ] Intégration Skool fonctionnelle
- [ ] Credentials clients chiffrés en base, jamais en clair
- [ ] Retry 3× avec backoff via Inngest (`step.run`)
- [ ] Event `delivery_failed_persistent` créé après 3 échecs
- [ ] `delivery_status` visible dans la fiche de vente
- [ ] Le paiement n'est jamais bloqué par un échec de livraison
- [ ] Tests des 3 scénarios passant en CI

---

## ✅ JALON 2 · repère 25 janvier

> **Condition de passage :** tous les critères de S6 à S9 cochés.

- [ ] Un vendeur crée une offre
- [ ] La vend via une page de vente
- [ ] L'acheteur reçoit automatiquement son accès ou son fichier

---

## CHECKPOINT 3 — Pilotage

### S10 — Jobs & infrastructure Inngest · repère 1er fév

**Objectif de la semaine :** Inngest (installé en S9) prend en charge les webhooks entrants ; infrastructure de jobs complète et vérifiable.

**Ordre de réalisation :**

1. **Retry webhooks entrants** — `inngest/functions/webhook-retry.ts` : transformer le retry inline de la route webhook en fonction Inngest avec `step.run` et délai configurable. Même pattern que `delivery-retry.ts` déjà en place.

2. **Job de test** — `inngest/functions/health-check.ts` : job déclenché manuellement depuis le dashboard Inngest, exécuté avec un délai d'1 minute, résultat vérifiable.

3. **Vérification dashboard** — s'assurer que tous les jobs (livraison + webhooks) sont lisibles dans le dashboard Inngest : file d'attente, historique, échecs.

4. **Polling des paiements** — Inngest remplace le **déclencheur** du polling S4 (pg_cron + pg_net) en appelant les mêmes fonctions (`pollDueAttempts` / `pollAttempt`) : la logique ne change pas (cadence en base, N = 7, réservation par compare-and-swap). Le job pg_cron est désactivé une fois la fonction Inngest en place.

5. **Nettoyage périodique `visit_dedup`** — `inngest/functions/visit-dedup-cleanup.ts` : fonction cron quotidienne qui supprime les lignes de plus de quelques jours. Cette table n'a d'utilité que pour répondre à "ce visiteur est-il déjà passé aujourd'hui" (`docs/schema-design-notes.md`) — contrairement à `events`/`transactions`, rien à conserver indéfiniment. Accumule depuis S8 sans purge (Inngest pas encore installé à ce moment) ; ce job résorbe le retard à son premier passage.

**Modules concernés :**
```
inngest/functions/webhook-retry.ts        ← nouveau
inngest/functions/health-check.ts         ← nouveau
inngest/functions/visit-dedup-cleanup.ts  ← nouveau
inngest/functions/poll-payments.ts        ← nouveau (déclencheur seul, logique dans lib/payments/polling.ts)
app/api/inngest/route.ts                  ← enrichi (nouvelles fonctions enregistrées)
```

**Critères de validation :**
- [ ] Retry des webhooks entrants géré par Inngest (`webhook-retry.ts`)
- [ ] Job différé testé avec délai d'1 minute (`health-check.ts`)
- [ ] Dashboard Inngest lisible : jobs livraison + webhooks, file d'attente, échecs visibles
- [ ] Polling des paiements déclenché par Inngest (même logique qu'en S4), job pg_cron désactivé
- [ ] Purge quotidienne de `visit_dedup` active (`visit-dedup-cleanup.ts`), lignes de plus de quelques jours supprimées

---

### S11 — Fiche client timeline · repère 8 fév

**Objectif de la semaine :** le différenciateur principal — vue complète du parcours d'un client.

**Ordre de réalisation :**

1. **Liste des clients** — `app/(dashboard)/customers/page.tsx` : table paginée, filtrée par `space_id` via RLS (corrigé — `customers` se rattache à l'espace, pas au compte, `docs/schema-design-notes.md`), triée par dernière activité.

2. **Résolution multi-tentatives** — vérifier que les événements multiples d'un même acheteur (même email normalisé) sont bien regroupés sous un seul `customer_id`. Le téléphone n'est jamais un signal de matching ou de fusion, automatique ou manuel : une correspondance de téléphone entre deux `customer_id` d'emails différents ne doit jamais être proposée comme fusion possible.

3. **Fiche client** — `app/(dashboard)/customers/[id]/page.tsx` :
   - En-tête : téléphone, email, stats agrégées
   - Timeline chronologique : requête sur `events` + `transactions` + `deliveries` triés par `created_at`
   - Chaque événement rendu avec son type (icône différente), horodatage, et données clés

4. **Stats agrégées** — `lib/analytics/customer.ts` : total dépensé, nombre d'achats, panier moyen, premier achat, dernier achat. Requête SQL unique.

5. **Composants timeline** — `components/timeline/` : composants réutilisables par type d'événement. À soigner particulièrement (différenciateur principal, PRD §13).

**Modules concernés :**
```
app/(dashboard)/customers/page.tsx
app/(dashboard)/customers/[id]/page.tsx
lib/analytics/customer.ts
components/timeline/
```

**Critères de validation :**
- [ ] Liste clients paginée, cliquable, triée par dernière activité
- [ ] Fiche client accessible depuis la liste
- [ ] Timeline chronologique complète : visites, tentatives de paiement, échecs avec cause, achats, livraisons
- [ ] Stats par client : total dépensé, nombre d'achats, panier moyen, premier/dernier achat
- [ ] Tentatives multiples du même acheteur (même email normalisé) regroupées sous un seul `customer_id` — jamais par correspondance de téléphone
- [ ] Rendu visuel soigné — c'est le différenciateur principal du produit

---

### S12 — Page Revenue · repère 15 fév

**Objectif de la semaine :** le vendeur comprend où il perd des conversions.

**Ordre de réalisation :**

1. **Requêtes d'agrégation** — `lib/analytics/revenue.ts` : revenu total/en attente/réglé, funnel par type d'event, taux d'abandon par étape, répartition `failure_reason`, performance par offre et par lien.

2. **Page Revenue** — `app/(dashboard)/revenue/page.tsx` : métriques en haut, funnel, breakdowns. Filtre temporel (7j / 30j / 90j).

3. **Montants avec devise** — tous les montants en devise de zone du compte, avec `tabular-nums`.

**Modules concernés :**
```
lib/analytics/revenue.ts
app/(dashboard)/revenue/page.tsx
components/analytics/
```

**Critères de validation :**
- [ ] Revenu total, en attente, réglé affiché avec devise
- [ ] Funnel : vues → checkouts démarrés → paiements tentés → réussis
- [ ] Taux d'abandon par étape de checkout
- [ ] Répartition des causes d'échec (`failure_reason`)
- [ ] Performance par offre et par lien de paiement
- [ ] Filtre temporel fonctionnel (7j / 30j / 90j)
- [ ] Sessions de test (`is_test`) exclues de toutes les statistiques, par une source unique (vue `live_transactions` ou équivalent, prévue le 22 déc.), prouvé par un test d'intégration

---

### S13 — Webhook sortant · repère 22 fév

**Objectif de la semaine :** le vendeur peut brancher ses outils (Make, n8n).

**Ordre de réalisation :**

1. **Configuration dans le dashboard** — `app/(dashboard)/settings/webhooks/page.tsx` : URL de destination, génération d'un secret HMAC. Secret affiché une seule fois, stocké hashé.

2. **Constructeur de payload** — `lib/webhooks/outgoing.ts` : payload normalisé pour `payment_succeeded`, `payment_failed`. Signature HMAC-SHA256 dans le header `X-SioPay-Signature`. Aucune donnée sensible dans le payload.

3. **Fonction Inngest de livraison** — `inngest/functions/webhook-delivery.ts` : `step.run` pour l'envoi HTTP, retry avec backoff sur 5xx/timeout, abandon après N tentatives.

4. **Log de livraison** — table `webhook_deliveries` (id, account_id, event_type, url, status_code, delivered_at, attempts). Visible dans Paramètres → Webhooks.

5. **Test Make/n8n** — créer un scénario de test qui reçoit le webhook et log les données.

**Modules concernés :**
```
lib/webhooks/outgoing.ts
inngest/functions/webhook-delivery.ts
app/(dashboard)/settings/webhooks/
```

**Critères de validation :**
- [ ] URL de webhook configurable par compte
- [ ] Événements sortants : `payment_succeeded`, `payment_failed` (pas de `refund_issued` — SioPay ne gère pas le remboursement, décision du 20 sept)
- [ ] Payload signé HMAC-SHA256, aucune donnée sensible
- [ ] Retry avec backoff via Inngest
- [ ] Log de livraison visible côté vendeur
- [ ] Testé avec un vrai scénario Make ou n8n

---

## ✅ JALON 3 · repère 22 février

> **Condition de passage :** tous les critères de S10 à S13 cochés.

- [ ] Le vendeur voit le parcours complet de chaque client
- [ ] Les stats de conversion sont lisibles
- [ ] Le vendeur peut brancher ses outils via webhook sortant

---

## CHECKPOINT 4 — Automatisations

### S14 — Moteur & premier playbook · repère 1er mars

**Objectif de la semaine :** les relances tournent sur le canal email.

**Ordre de réalisation :**

1. **SES en production** — demander sortie du sandbox AWS SES ; vérifier le domaine d'envoi (DKIM, SPF, DMARC). Variables : `AWS_SES_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`.

2. **Interface MessagingProvider** — `lib/messaging/provider.ts` :
   ```ts
   interface MessagingProvider {
     channel: 'email' | 'whatsapp' | 'sms'
     send(params: MessageParams): Promise<MessageResult>
   }
   ```

3. **Implémentation SES** — `lib/messaging/providers/ses.ts` via `@aws-sdk/client-ses`. Identité d'envoi par vendeur.

4. **Moteur de playbooks** — `lib/automations/engine.ts` : structure `{ trigger, delay, conditions[], action }` stockée en JSON dans une table `playbooks`. Évaluation par une fonction Inngest périodique.

5. **Playbook "abandon de checkout"** — `lib/automations/playbooks/checkout-abandon.ts` : déclenché 30min après l'abandon, message prédéfini avec lien de reprise, activable en 1 clic.

6. **Isolation de réputation** — table `vendor_email_identities`. Bounces/plaintes SNS traités par `app/api/ses/sns/route.ts`, qui blackliste les adresses dans `suppressed_emails`.

**Modules concernés :**
```
lib/messaging/provider.ts
lib/messaging/providers/ses.ts
lib/automations/engine.ts
lib/automations/playbooks/checkout-abandon.ts
inngest/functions/automation-runner.ts
app/api/ses/sns/route.ts
```

**Critères de validation :**
- [ ] SES sorti du sandbox, domaine vérifié (DKIM, SPF, DMARC)
- [ ] Interface `MessagingProvider` abstraite et canal-agnostic
- [ ] Moteur de playbooks : déclencheur → délai → condition → action
- [ ] Playbook "abandon de checkout" activable en 1 clic et opérationnel
- [ ] Identité SES distincte par vendeur (isolation de réputation)
- [ ] Bounces et plaintes traités via SNS, adresses supprimées automatiquement

---

### S15 — Playbooks & crédits · repère 8 mars

**Objectif de la semaine :** trois playbooks actifs, modèle économique en base.

**Ordre de réalisation :**

1. **Playbook "échec par cause"** — `lib/automations/playbooks/payment-failure.ts` : déclencheur `payment_failed`, condition sur `failure_reason`, message adapté à chaque cause.

2. **Playbook "client dormant 30j"** — `lib/automations/playbooks/dormant-customer.ts` : déclencheur `no_purchase_since`, délai 30 jours, message de réengagement.

3. **Modèle de crédits** — `lib/billing/credits.ts` :
   - Table `credit_ledger` (id, account_id, delta, reason, created_at) — journal immuable
   - Coût par type d'action : `email` = 1 crédit, configurable par canal
   - Fonction `debitCredits(account_id, amount, reason)` appelée avant chaque action

4. **Affichage du coût** — avant activation d'un playbook : coût estimé par déclenchement et fréquence attendue.

5. **Dégradation douce** — si `credits_remaining < 0` : tolérer jusqu'à -20%, loguer l'alerte, notifier le vendeur, jamais couper une séquence en cours.

6. **Table `plans`** — alimenter avec les paliers (noms et limites de crédits). Prix réels fixés en S18.

**Modules concernés :**
```
lib/automations/playbooks/payment-failure.ts
lib/automations/playbooks/dormant-customer.ts
lib/billing/credits.ts
```

**Critères de validation :**
- [ ] Playbook "échec de paiement par cause" — message adapté selon `failure_reason`
- [ ] Playbook "client dormant 30j" fonctionnel
- [ ] Compteur de crédits d'automatisation avec journal immuable
- [ ] Coût affiché avant activation d'un playbook
- [ ] Dégradation douce : dépassement toléré, notification vendeur, jamais de coupure en pleine séquence
- [ ] Table `plans` avec paliers (montants injectables en S18)

---

### S16 — Attribution · repère 15 mars

**Objectif de la semaine :** chaque relance est tracée jusqu'à la conversion qu'elle produit.

**Ordre de réalisation :**

1. **Attribution ID** — à l'envoi de chaque message automatisé, générer un `attribution_id` (UUID) stocké dans l'event. L'URL de reprise inclut `?ref=[attribution_id]`.

2. **Capture de la conversion** — si un paiement succeed avec un `ref` valide en session, créer un event `conversion_attributed` liant `attribution_id` → `transaction_id`.

3. **Calcul ROI** — `lib/automations/attribution.ts` : revenu attribué, coût en crédits × prix unitaire, ratio affiché par playbook.

4. **Affichage dashboard** — `app/(dashboard)/automations/[id]/page.tsx` : "Ce playbook t'a rapporté X pour Y crédits consommés".

5. **Rentabilité par client** — dans la fiche client : total des coûts de relance vs total des revenus générés.

**Modules concernés :**
```
lib/automations/attribution.ts
app/(dashboard)/automations/[id]/page.tsx
app/(dashboard)/customers/[id]/page.tsx    ← enrichi
```

**Critères de validation :**
- [ ] Chaque relance porte un `attribution_id` unique
- [ ] Conversion après relance tracée jusqu'au `transaction_id`
- [ ] "Ce playbook t'a rapporté X" affiché sur chaque playbook actif
- [ ] Coût en crédits vs revenu généré visible par playbook
- [ ] Rentabilité par client calculable depuis la fiche client

---

## ✅ JALON 4 · repère 15 mars

> **Condition de passage :** tous les critères de S14 à S16 cochés.

- [ ] Les relances tournent automatiquement
- [ ] Le vendeur voit ce que chaque relance lui rapporte

---

## CHECKPOINT 5 — Durcissement

### S17 — Tests & sécurité · repère 22 mars

**Objectif de la semaine :** le produit est fiable, les surfaces d'attaque sont fermées.

**Ordre de réalisation :**

1. **Tests E2E** — installer Playwright. Scénario principal : visite page de vente → checkout complet → vérification en base. Scénario secondaire : webhook rejoué → idempotence vérifiée.

2. **Revue du noyau monétaire** — second agent (session séparée) relit `lib/payments/` et `supabase/migrations/` avec focus : idempotence, RLS, chiffrement, gestion des erreurs.

3. **Audit sécurité** — checklist : aucune donnée sensible dans les logs (grep systématique), RLS étanche (test cross-account), secrets en variables d'environnement uniquement, headers HTTP (HSTS, CSP, X-Frame-Options dans `next.config.ts`).

4. **Rate limiting Upstash** — remplacer `lib/rate-limit.ts` (compteur en mémoire de S4) par `@upstash/ratelimit`. Variables : `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`. Étendre la protection à tous les endpoints publics : webhooks entrants, checkout, téléchargement signé. Le compteur en mémoire de S4 est supprimé.

5. **Tests de charge** — k6 ou artillery sur les endpoints publics. Objectif : pas de dégradation visible sous 50 req/s.

6. **Sentry** — traiter les erreurs critiques remontées depuis S4. *(`tracesSampleRate` : fait le 23 déc., avant la fusion de S4 — `tracesSampler` à 0,1, 0 pour le cron.)*

**Modules concernés :**
```
tests/e2e/
lib/rate-limit.ts
middleware.ts                   ← enrichi avec rate limiting
next.config.ts                  ← headers de sécurité
```

**Critères de validation :**
- [ ] Parcours complet testé de bout en bout avec Playwright
- [ ] Idempotence testée E2E : webhook rejoué → une seule transaction
- [ ] Revue croisée du noyau monétaire par un second agent, résultats traités
- [ ] Audit : aucune donnée sensible en clair dans les logs
- [ ] RLS étanche confirmée cross-account
- [ ] Secrets uniquement en variables d'environnement
- [ ] Headers de sécurité HTTP configurés (HSTS, CSP, X-Frame-Options)
- [ ] Rate limiting Upstash actif sur tous les endpoints publics (remplace le compteur en mémoire de S4) — la route webhook garde la règle du 22 déc. : toujours 200, jamais 429, webhook non traité au-delà du seuil
- [ ] Tests de charge validés (pas de dégradation sous 50 req/s)
- [ ] Erreurs Sentry critiques traitées
- [x] Traces Sentry à 0,1, jamais le cron de polling (`tracesSampler`, 23 déc.)

---

### S18 — Polish & démo · repère 29 mars

**Objectif de la semaine :** un inconnu peut acheter sans aide.

**Ordre de réalisation :**

1. **Onboarding** — `app/(dashboard)/onboarding/page.tsx` : wizard 3 étapes (créer offre → connecter passerelle → partager le lien). Objectif : lien partageable en moins de 5 minutes.

2. **États vides** — passer en revue toutes les vues dashboard et ajouter un état vide (illustration + action principale) : offres, clients, liens, automatisations.

3. **Messages d'erreur** — audit de tous les `try/catch` et retours d'erreur côté UI : remplacer les codes techniques par des messages actionnables.

4. **Nettoyage** — supprimer `app/sentry-example-page/` et `app/api/sentry-example-api/`.

5. **Prix des formules** — injecter les valeurs dans la table `plans`. Afficher la page de tarifs.

6. **Test externe** — session avec un testeur qui n'a jamais vu le produit. Observer sans intervenir. Lister les points de friction. Corriger.

**Critères de validation :**
- [ ] Onboarding minimal : créer sa première offre et obtenir un lien en moins de 5 minutes
- [ ] États vides soignés sur toutes les vues dashboard
- [ ] Messages d'erreur clairs et actionnables (aucun code technique exposé)
- [ ] `app/sentry-example-page/` et `app/api/sentry-example-api/` supprimés
- [ ] Prix des formules fixés et affichés
- [ ] Un testeur externe fait un achat complet sans aide

---

## ✅ JALON FINAL · repère début avril 2027

> **Condition de passage :** tous les critères de S17 et S18 cochés.

- [ ] Un inconnu peut acheter sans aide
- [ ] Le produit est sécurisé et fiable
- [ ] Le vendeur est autonome dès l'onboarding

---

## Grille de décision en cas de retard

Repères des jalons : JALON 1 — 28 décembre · JALON 2 — 25 janvier · JALON 3 — 22 février · JALON 4 — 15 mars · JALON FINAL — début avril 2027.

Leviers d'allègement, dans cet ordre :
1. Passer de 3 playbooks à 1 (garder "abandon de checkout")
2. Reporter la seconde intégration de livraison
3. Reporter la seconde passerelle après le lancement
4. Simplifier la page Revenue (garder la timeline client, c'est le différenciateur)

**Ne jamais alléger le Checkpoint 1.**

