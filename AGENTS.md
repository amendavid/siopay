<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

---

## Garde-fous de travail

1. **Contrôle de contradiction** : avant d'écrire du code, confronter le prompt à `AGENTS.md`, `PLAN.md` et `PRD.md`. Si une consigne contredit une décision documentée, **s'arrêter** et signaler la contradiction (citation des deux textes) au lieu de choisir.
2. **Actions difficiles à défaire** — migration créée ou appliquée, fusion dans `main`, paiement réel, suppression de données ou de transactions chez une passerelle : uniquement si le prompt l'autorise **nommément** ; sinon, proposer et s'arrêter.
3. **Invariants du noyau paiement** (à citer dans chaque rapport qui les touche) :
   - Une session porte plusieurs tentatives ; ne jamais bloquer une nouvelle tentative ; rouvrir ≠ réessayer ; double paiement détecté et signalé.
   - Le webhook est un déclencheur non fiable ; le statut vient du GET authentifié sur l'`external_id` connu de notre base.
   - Le montant vient toujours de notre base, jamais du navigateur ; comparaison sur `amount`, jamais `amount_debited`.
   - Jamais de token, clé ou objet de transaction brut dans les logs, Sentry, réponses.
   - SioPay n'appelle jamais un endpoint de débit, de transfert sortant ni de remboursement, sur aucune passerelle ; il ne fait que créer des encaissements et lire leur statut. On ne peut pas garantir que la clé d'un vendeur ne permet pas de débiter. (décision d'Amen du 19 déc.)
   - Jamais de ligne de transaction avec `external_id` vide, **sauf en méthode 2** (un seul appel, ex. FeexPay), le temps d'obtenir la référence, et jamais sur un paiement réussi (décision d'Amen du 24 déc., garantie par la base).
4. **Tout rapport** contient une section « Invariants touchés » et une section « NON FAIT / ÉCARTS ».
5. **Origine des règles** : une règle n'entre dans `AGENTS.md` que si le prompt la présente comme une décision d'Amen.
6. **Un arrêt demandé est un arrêt** (décision d'Amen du 31 déc.) : quand la consigne est de s'arrêter au moindre résultat inattendu, on s'arrête et on rend compte **avant** l'étape suivante, surtout en production, même si l'analyse montre que l'écart est sans conséquence : c'est Amen qui décide de continuer. *Origine : à la fusion de la PR n° 5, deux fichiers de tests de l'ancien code ont échoué à l'étape 4 ; l'analyse était juste et signalée, mais la fusion a été faite sans consulter Amen.*

---

> Pour le contexte produit (quoi / pourquoi), voir `PRD.md`.

---

## Démarrage

```bash
npm install          # installation des dépendances
npm run dev          # serveur de développement (next dev)
npm run build        # build de production
npm run start        # serveur de production local
npm run lint         # eslint (next/core-web-vitals + typescript)
```

Pas de framework de test configuré à ce stade.

---

## Stack installée

| Brique | Package / version |
|---|---|
| Framework | Next.js 16.3.4, App Router, React 19 |
| Langage | TypeScript 5, mode `strict` |
| Styles | Tailwind CSS v4 (`@tailwindcss/postcss`) |
| Composants UI | shadcn/ui (style `radix-nova`), Radix UI |
| Icônes | Lucide React |
| Monitoring | Sentry (`@sentry/nextjs` v10) |
| CSS utilities | `cn` (package `cn`), `class-variance-authority` |

**Prévu mais pas encore installé :** Supabase, Inngest, Upstash Redis, Cloudflare R2, Amazon SES.

---

## Structure des dossiers

```
app/                     # Routes Next.js App Router
  layout.tsx             # Layout racine (polices, metadata)
  globals.css            # Tokens de design + reset + shadcn CSS
  page.tsx               # Page d'accueil
  global-error.tsx       # Boundary d'erreur global (Sentry)
  api/                   # Route handlers
  sentry-example-page/   # Exemple Sentry — à supprimer avant le premier vrai écran

components/
  ui/                    # Composants shadcn/ui installés (ne pas modifier manuellement)

lib/
  utils.ts               # Re-export de `cn` — ne pas enrichir ad hoc

public/                  # Assets statiques servis tel quel

instrumentation.ts       # Point d'entrée Next.js — charge sentry.server/edge selon le runtime
instrumentation-client.ts # Init Sentry côté client (nouvelle convention Next.js App Router)
sentry.server.config.ts  # Init Sentry côté serveur (chargé par instrumentation.ts)
sentry.edge.config.ts    # Init Sentry edge (chargé par instrumentation.ts)
next.config.ts           # Config Next.js (wrappée par withSentryConfig)
components.json          # Config shadcn/ui
```

### Où ajouter du code nouveau

| Type | Emplacement |
|---|---|
| Nouveau composant UI shadcn | `npx shadcn add <composant>` → `components/ui/` |
| Composant métier / feature | `components/<feature>/` (convention proposée, pas encore établie) |
| Logique partagée | `lib/<module>.ts` |
| Hooks React | `hooks/` |
| Route page | `app/<segment>/page.tsx` |
| Route API | `app/api/<segment>/route.ts` |
| Server action | `app/<segment>/actions.ts` ou `lib/actions/<module>.ts` |

---

## Conventions de code

### Typage

- TypeScript strict activé — pas de `any`, pas de cast abusif
- Toutes les props de composant typées avec `React.ComponentProps` ou une interface dédiée
- Un montant n'existe jamais seul : toujours un objet `{ amount: number; currency: string }` (règle PRD §4)

### Nommage

- Fichiers composants : `PascalCase.tsx`
- Fichiers utilitaires et hooks : `camelCase.ts`
- Constantes de configuration (pays, devises, opérateurs) : `UPPER_SNAKE_CASE` dans des fichiers de config dédiés, jamais inline dans la logique métier

### Composants

- Server Components par défaut — ajouter `"use client"` uniquement si nécessaire (interactivité, hooks, effets)
- Les composants `components/ui/` viennent de shadcn et utilisent `cn` importé depuis le package `cn` (pas depuis `@/lib/utils`, sauf pour la compat shadcn)
- `asChild` via `Slot.Root` de `radix-ui` (pas `@radix-ui/react-slot`)

### Gestion des erreurs

- Ne jamais avaler silencieusement une erreur dans le noyau de paiement
- Toujours loguer via Sentry (`Sentry.captureException`) avant de relancer ou de répondre avec une erreur
- Aucune donnée sensible dans les messages d'erreur ou les logs (clés API, tokens, numéros de téléphone)

### Patterns à suivre

- Logique métier dans `lib/`, pas dans les composants ni dans les routes
- Une route handler ne fait qu'orchestrer : valider l'entrée, appeler la lib, retourner la réponse
- Les passerelles de paiement implémentent une interface commune — le code appelant ne connaît pas le nom de l'agrégateur (PRD §4)

### Patterns à éviter

- `useEffect` pour charger des données — utiliser les Server Components ou les Server Actions
- Logique conditionnelle basée sur un pays, une devise ou une langue codée en dur
- Montants sans devise associée, n'importe où (BDD, API, UI)

---

## Design system

Tous les tokens sont dans `app/globals.css`, dans le bloc `@theme`. Tailwind v4 : pas de `tailwind.config.js`, la configuration se fait entièrement en CSS.

### Couleurs

| Token | Valeur | Usage |
|---|---|---|
| `brand-500` | `#1E6DF6` | Actions : boutons, liens, focus, montant total |
| `brand-600` | `#1553C4` | Hover, texte sur fond clair |
| `success-500` | `#34C759` | Confirmations, réductions, statuts de succès |
| `success-600` | `#22A34A` | Texte vert sur fond clair |
| `danger-500` | `#DC2626` | Erreurs |
| `warning-500` | `#F59E0B` | Avertissements |
| `ink-900` | `#0A0A0A` | Texte principal |
| `ink-700` | `#404040` | Texte secondaire |
| `ink-500` | `#737373` | Texte tertiaire |
| `ink-300` | `#D4D4D4` | Bordures |
| `ink-50` | `#FAFAFA` | Fond de page |

**Regle absolue :** `success-*` est réservé aux états de succès/confiance — jamais décoratif. `brand-*` porte l'action.

### Typographie

- `font-sans` → Plus Jakarta Sans (`--font-jakarta`) — corps de texte, interface
- `font-serif` → Instrument Serif (`--font-instrument`) — titres éditoriaux, titre produit sur le checkout, montant total uniquement
- Montants : `font-sans` + classe `.tabular` ou attribut `data-amount` (active `tabular-nums`) — obligatoire sur tout affichage de chiffre financier

### Rayons et ombres

Utiliser les tokens `--radius-sm/DEFAULT/md/lg/xl` et `--shadow-xs/sm/md`. Pas de valeurs arbitraires.

### Ajouter un composant shadcn

```bash
npx shadcn add <composant>
```

Les fichiers générés vont dans `components/ui/`. Ne pas les modifier manuellement sauf nécessité absolue — les mises à jour shadcn les écraseraient.

---

## Base de données (Supabase)

**Pas encore configuré.** Cette section documente les conventions à suivre quand Supabase sera ajouté.

Quand Supabase sera installé :
- Region : `eu-central-1` (Frankfurt). Les fonctions Vercel tournent à côté, en `fra1` (`vercel.json`, `"regions": ["fra1"]` ; décision d'Amen du 21 déc.) — chaque requête à la base évite un aller-retour transatlantique.
- Toutes les tables en `snake_case`
- Chaque table a `id uuid primary key default gen_random_uuid()`, `created_at timestamptz default now()`, `updated_at timestamptz default now()` — **exception** : une table de référence dont la clé technique est aussi la clé métier utilisée ailleurs dans le schéma (ex. `currencies.code`, `countries.code`, `gateways.code`, `processors.code`) utilise cette clé comme `primary key text`, sans `id uuid` séparé qui ne serait jamais référencé. Ne s'applique pas aux tables métier (clients, transactions...) ni aux tables de référence sans clé naturelle stable (`payment_methods`, par exemple, garde `id uuid`).
- **Choix `on delete cascade` vs `restrict` sur une FK** : `cascade` pour une table sans valeur indépendante de son parent et sans historique financier/d'usage propre (ex. une page de vente n'a plus de sens sans son lien de paiement, un compteur de visites n'a plus de sens sans sa cible). `restrict` dès qu'une table porte elle-même une preuve financière ou d'usage (transactions, livraisons, utilisations de code promo...), ou que la cascade pourrait traverser silencieusement jusqu'à une telle preuve en remontant la chaîne de FK. **Effet d'enchaînement à anticiper, pas un bug** : un `cascade` en amont peut être bloqué par un `restrict` plus loin dans la chaîne — ex. supprimer un espace cascade en théorie vers ses clients, mais un client qui a un historique d'achat bloque via le `restrict` posé sur les sessions de checkout qui le référencent, donc la suppression de l'espace échoue dans son ensemble. C'est le mécanisme de protection voulu : le `cascade` en amont ne "s'active" réellement que pour les lignes sans historique, le `restrict` en aval fait le vrai travail. Toute nouvelle table doit choisir consciemment entre les deux selon ce principe, pas par défaut ou par analogie approximative avec la table la plus proche.
- **Colonne `text` contrainte — trois stratégies, à choisir consciemment** : vocabulaire métier fermé et stable, rarement amené à grossir → `text` + `check` sur une liste de valeurs (ex. `payment_mode`, les colonnes `status`). Valeur qui porte des métadonnées propres (nom affiché, logo, statut actif...) et/ou qui vit sur `transactions` (la table la plus sensible, où l'intégrité relationnelle prime sur la friction d'une migration) → `text` + FK vers une vraie table de référence. Liste ouverte, explicitement pensée pour grossir sans jamais toucher au schéma (nouveau gateway, nouveau template, nouveau type d'événement) → `text` seul, sans `check` ni FK, validé côté app contre un registre de code — un `check`/une FK y figerait une liste qui doit au contraire rester extensible par un simple ajout de code.
- RLS activé sur toutes les tables dès la création — jamais désactivé
- Isolation vendeur via RLS : les tables métier (`customers`, `offers`, `payment_links`, `sales_pages`, `checkout_sessions`, `transactions`, `events`, `deliveries`, `gateway_credentials`, `integrations`...) se rattachent à `space_id`, pas directement à un compte — `space_id` remonte à `spaces.account_id → accounts.user_id = auth.uid()` via la fonction `private.user_owns_space(space_id)` (voir `docs/schema-design-notes.md`). `accounts` elle-même est la seule table dont la policy compare directement `user_id = auth.uid()`, sans intermédiaire. **RLS couvre la lecture, pas l'écriture** : toutes les policies sont `for select` — aucune `for all`/`with check`. Aucun client navigateur n'écrit en authentifié direct (architecture à deux clients : `createServerClient()` service role côté serveur, `createBrowserClient()` anon côté client, sans client "navigateur authentifié en écriture") ; toute écriture passe par le service role depuis une Server Action, avec l'ownership vérifié côté application avant l'appel — RLS n'est ici qu'un filet de sécurité en lecture contre une fuite accidentelle, pas le mécanisme d'accès primaire.
- **Piège PostgREST : `count` est toujours `null` sur les mutations.** Sur une opération `.update()`, `.insert()` ou `.delete()`, l'option `{ count: 'exact', head: true }` passée à `.select()` ne peuple jamais `count` — la valeur revient systématiquement `null` (PostgREST ne renvoie le count que pour les requêtes GET, pas pour les mutations PATCH/POST/DELETE). **Conséquence :** un pattern comme `const { count } = await db.from('t').update(…).select('id', { count: 'exact', head: true }); return count > 0` est toujours faux, même quand la mutation a bien touché des lignes. **Pattern correct :** utiliser `.select('id')` sans `count` ni `head`, et vérifier `data.length > 0`. Ce bug a été découvert en S3 sur `writeTransactionStatus` — le CAS semblait toujours rater contre la vraie base alors que les tests unitaires mockés passaient.
- Migrations via Supabase CLI (`supabase migration new <nom>`) — jamais de modification de schéma hors migration
- **`supabase/config.toml`** (décisions d'Amen des 19 et 23 déc.) : construit le 23 déc. depuis les réglages de **production** (lecture GET de l'API de gestion) ; chaque écart à la valeur par défaut de la CLI y est marqué `PRODUCTION`, aucun secret (références `env(...)` seulement). Les branches de prévisualisation l'appliquent ; la production ne le reçoit que si « Deploy to production » est activé (il reste OFF). Tout changement de réglage de production se reporte dans ce fichier.
- **Versions de PostgREST différentes** (décision d'Amen du 23 déc.) : tant que la production et les branches n'ont pas la même version de PostgREST (23 déc. : production 14.5, branches 17.2), **avant toute fusion qui touche au chemin de paiement**, rejouer en lecture (GET seulement, aucune ligne métier lue : identifiants impossibles, `limit=0`) sur la production les requêtes PostgREST du chemin de paiement — `resolveCaptureStrategies` (par pays et par identifiants), `credentialForReference`, `pollDueAttempts`, `expireIfSessionPaid`, `loadPrice`, et toute nouvelle requête à inclusion ou filtre imbriqué. Toute requête dont l'ordre compte porte un `order` explicite (jamais l'ordre implicite d'une version).
- `lib/db/types.ts` est toujours généré par `supabase gen types typescript --linked`, jamais écrit à la main ; si la génération échoue, s'arrêter et le signaler.
- **Aucune migration n'est créée ni appliquée sans autorisation explicite dans le prompt** ; sinon, proposer le SQL dans le rapport. Une migration déjà appliquée ne se modifie jamais (SQL) : on corrige par une nouvelle migration.
- **Données de référence** — référentiels (`countries`, `currencies`, `processors`, `payment_methods`, `gateways`) et **capacités** passerelle × méthode : insérées uniquement par migration versionnée, jamais à la main (ni Studio, ni script, ni test qui les laisse en place). La **politique admin** de capture et les **préférences vendeur** sont des données opérationnelles, modifiables à chaud sans migration.
- **Environnements** (décision d'Amen du 9 déc.) : les tests d'intégration et les migrations passeront par des **branches Supabase** (une branche de prévisualisation par PR ; persistante seulement si besoin). **Migrations en production** (décision d'Amen du 23 déc., remplace « les migrations n'atteignent la production qu'à la fusion ») : elles arrivent en production au moment de la fusion, **appliquées JUSTE AVANT la fusion**, et **seulement si elles sont additives** — l'ancien code en production doit continuer de fonctionner sans elles. Une migration non additive se découpe (ajout avant la fusion, retrait dans une fusion ultérieure). **Tout se teste en ligne, jamais en local** (décision d'Amen du 23 déc.) : préversions Vercel et branches Supabase ; l'URL du site d'authentification est celle de la production. Depuis le 9 déc. : plus aucune migration appliquée directement sur la base de production ; tant que les branches ne sont pas en place, une migration est proposée, pas appliquée.
- **Plus de tests ni de migrations sur la production** (décision d'Amen du 9 déc.) : les tests d'intégration ne tournent **plus** sur la base de production et aucune migration n'y est appliquée hors de la règle de fusion ci-dessus (juste avant la fusion, additive, autorisation nommée). Ils lisent **uniquement** `.env.test.local` (jamais `.env.local`) et refusent de démarrer si l'URL Supabase est celle de la production (`SUPABASE_PRODUCTION_REF`). Le branching Supabase est actif depuis le 19 déc. : `npm run test:integration` tourne **uniquement** sur une branche de prévisualisation (identifiants récupérés par `supabase branches get`). **CI** (décision d'Amen du 28 déc.) : une PR qui modifie `supabase/` ou `lib/payments/` **échoue** si les tests d'intégration ne peuvent pas tourner (branche Supabase absente) ; ils ne sont sautés que pour les autres PR.
- Les secrets Supabase (service role key) ne sont accessibles que côté serveur, jamais exposés au client
- **Toute table qui stocke un secret externe** (clé API d'une passerelle de paiement, jeton d'accès d'un outil tiers connecté, et toute future variante du même besoin) suit le même pattern : les champs du secret sont assemblés en un objet JSON structuré, puis chiffré **comme un bloc unique** dans une colonne `bytea` nommée `credentials_encrypted` — jamais une colonne en clair par type de clé (`api_key`, `secret_key`... en clair côté schéma). Chiffrement applicatif via `libsodium-wrappers` (`lib/crypto/encrypt.ts`), clé dans la variable d'environnement serveur `ENCRYPTION_KEY` (jamais en base, jamais versionnée — détails dans « Variables d'environnement »). RLS activée sans aucune policy pour `anon`/`authenticated` : accès exclusivement service role, y compris pour l'affichage dashboard des métadonnées non sensibles de la même table. Appliqué à ce jour à `gateway_credentials` et `integrations` — toute table future de ce type doit suivre ce même pattern sans qu'il faille le repréciser.

---

## Variables d'environnement

| Variable | Usage | Secret |
|---|---|---|
| `SENTRY_AUTH_TOKEN` | Upload des source maps au build | Oui — dans `.env.sentry-build-plugin` uniquement |
| `NEXT_PUBLIC_SENTRY_DSN` | DSN Sentry (client, serveur, edge) | Non (public) — dans `.env.local` |
| `NEXT_PUBLIC_SUPABASE_URL` | URL du projet Supabase (`https://<ref>.supabase.co`) | Non (public) — dans `.env.local` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Clé anon/public Supabase, utilisée par `createBrowserClient()` | Non (public, protégée par RLS) — dans `.env.local` |
| `SUPABASE_SERVICE_ROLE_KEY` | Clé service role Supabase, utilisée par `createServerClient()` — bypasse RLS | Oui — serveur uniquement, jamais exposée au client |
| `SUPABASE_DB_PASSWORD` | Mot de passe Postgres du projet, requis par la CLI (`supabase link`, `supabase db push`) | Oui — serveur/CLI uniquement |
| `SUPABASE_ACCESS_TOKEN` | Token d'accès personnel Supabase, authentifie la CLI sans `supabase login` interactif | Oui — serveur/CLI uniquement |
| `ENCRYPTION_KEY` | Chiffrement applicatif de toute colonne `credentials_encrypted` (`gateway_credentials`, `integrations`, et toute table future du même type — voir « Base de données (Supabase) ») via `libsodium-wrappers`, `lib/crypto/encrypt.ts`. Une sous-clé dédiée en est dérivée par HKDF pour l'empreinte des références de webhook inconnues (`lib/observability/reference-fingerprint.ts`, décision du 30 déc.) : changer la clé change ces empreintes, sans autre effet | Oui — variable d'environnement serveur uniquement, jamais en base, jamais commitée, jamais dans un fichier `.env*` versionné |
| `CRON_SECRET` | Secret Bearer de `POST /api/cron/poll-payments` (polling autonome), comparé en temps constant. Même valeur que le secret Vault nommé lu par pg_cron + pg_net côté Supabase — valeur créée par le propriétaire dans Supabase et Vercel, jamais dans une migration ni dans le dépôt | Oui — serveur uniquement |
| `VERCEL_PROJECT_PRODUCTION_URL`, `VERCEL_BRANCH_URL` | Fournies par Vercel. Adresse publique du déploiement (`lib/app-url.ts`) : webhook et page de retour envoyés avec chaque paiement (PayDunya) | Non |
| `VERCEL_AUTOMATION_BYPASS_SECRET` | Fournie par Vercel quand un secret de contournement existe. Ajoutée à l'adresse du webhook **en préversion seulement** ; cette adresse n'est jamais journalisée | Oui |
| `SUPABASE_PRODUCTION_REF` | Référence du projet Supabase de production. Lue par le garde-fou des tests d'intégration (`test/integration-target.ts`), qui refuse de démarrer si l'URL testée est celle de la production. Dans `.env.test.local` en local, variable de dépôt GitHub `SUPABASE_PRODUCTION_REF` en CI | Non (identifiant de projet) |

**`.env.sentry-build-plugin` ne doit pas être commité.** Il contient le token d'auth Sentry. S'assurer qu'il est dans `.gitignore`.

**`.env.example`** existe (racine du repo) comme gabarit des variables ci-dessus, sans valeurs réelles — c'est le seul fichier `.env*` commité (exception explicite dans `.gitignore`, `!.env.example`). `.env.local` contient les vraies valeurs, n'est jamais commité.

Quand les autres services seront ajoutés, toutes les clés secrètes (Inngest signing key, clés API passerelles) sont serveur uniquement (`process.env.*` sans préfixe `NEXT_PUBLIC_`). Les clés des passerelles de paiement des vendeurs sont chiffrées au repos en base.

### Gouvernance de `ENCRYPTION_KEY`

**Accès en production (V1) :** le propriétaire du projet uniquement, via les variables d'environnement Vercel. Pas d'accès partagé, pas de gestionnaire de secrets dédié — il n'y a pas d'équipe à ce stade. **Cette réponse est spécifique à la V1 et devra être revue dès qu'un premier collaborateur technique rejoint le projet** (accès partagé = nécessité d'un vrai contrôle d'accès et probablement d'un gestionnaire de secrets, pas juste les env vars Vercel du propriétaire).

**Procédure de régénération**, si la clé doit un jour être changée (compromission suspectée, rotation de sécurité planifiée, départ de quelqu'un qui y avait accès) :

1. Générer une nouvelle clé (`ENCRYPTION_KEY_NEW`), la déployer **en plus de** l'ancienne — ne jamais retirer l'ancienne avant d'avoir migré toutes les lignes existantes, sous peine de rendre tout `credentials_encrypted` existant indéchiffrable.
2. Déployer une version de `lib/crypto/encrypt.ts` capable de déchiffrer avec l'ancienne clé et de chiffrer avec la nouvelle (double clé temporaire, ex. `ENCRYPTION_KEY` + `ENCRYPTION_KEY_PREVIOUS`).
3. Exécuter un script ponctuel : pour chaque ligne de **chaque table portant `credentials_encrypted`** (`gateway_credentials`, `integrations`, et toute table future du même type), déchiffrer avec l'ancienne clé, rechiffrer avec la nouvelle, écrire la ligne.
4. Une fois toutes les lignes migrées (vérifier qu'aucune ligne ne déchiffre plus qu'avec l'ancienne clé), retirer l'ancienne clé de la configuration et du code.
5. Documenter la date de rotation et la raison (même sommairement) — pas de table d'audit dédiée pour l'instant, une note suffit tant que ça reste rare.

Cette procédure est une proposition technique, pas encore exécutée ni testée — à valider avant d'en avoir réellement besoin plutôt qu'en urgence.

---

## Sécurité

Règles applicables à chaque contribution :

1. **Aucune donnée sensible dans les logs** — pas de clé API, token, numéro de téléphone, ni contenu de webhook en clair
2. **Webhook entrant = simple signal « tu peux vérifier »** — seul l'`external_id` est extrait du payload, aucun statut n'y est jamais lu ; le statut vient toujours du GET authentifié avec les clés du vendeur. Garde-fous S3 : référence inconnue ou terminale → aucun appel sortant, anti-rafale par tentative **sans perte de signal** (décision d'Amen du 22 déc., option A) : un webhook freiné n'est **jamais jeté** — réponse 200 immédiate et **une** revérification programmée à la fin de la fenêtre de 5 s (`after()` de Next, après la réponse) ; plusieurs webhooks freinés sur la même référence ne donnent qu'une revérification (verrou en mémoire par référence) ; la revérification passe par le chemin habituel (`verifyAndFetchStatus` : référence inconnue, tentative terminale, écriture conditionnelle, webhook tardif sur une tentative `expired`) ; jamais plus d'un GET par 5 s et par référence sur une instance (fenêtre mesurée au moment de la décision, avant la lecture en base qui précède le GET : l'heure des GET varie de cette latence) ; **rate limiting sans jamais répondre 429** (décision d'Amen du 22 déc.) : au-delà de 600 webhooks/min par IP, le webhook n'est **pas traité** (aucune lecture en base, aucun GET), la route répond quand même **200**, écrit une ligne `webhook_decision` `rate_limited` et envoie **une** alerte Sentry par fenêtre (passerelle, id passerelle, compteur) ; le polling prend le relais. Raison : en production, les webhooks de **tous** les vendeurs arrivent depuis les mêmes IP de FedaPay — un plafond par IP est un plafond global — et un 429 déclencherait jusqu'à 9 renvois FedaPay. L'anti-rafale par transaction reste la protection principale. Pas de vérification de signature (abandonnée le 20 sept, PRD « Fiabilité du noyau de paiement »)
3. **Idempotence sur le noyau de paiement** — un même webhook reçu plusieurs fois ne crée qu'une seule transaction
4. **Isolation des données vendeurs** — RLS en BDD, vérification d'ownership dans chaque server action qui touche une ressource
5. **Validation à l'entrée** — parser et valider tout ce qui vient de l'extérieur (formulaires, webhooks, params URL) ; faire confiance au code interne
6. **Pas de commission** — SioPay n'appelle jamais un endpoint de débit, de transfert sortant ni de remboursement, sur aucune passerelle ; il ne fait que créer des encaissements et lire leur statut. On ne peut pas garantir que la clé d'un vendeur ne permet pas de débiter. (décision d'Amen du 19 déc.)
7. **SioPay ne détient jamais de fonds** — toute feature qui ferait transiter de l'argent par SioPay est interdite (PRD §4)

---

## Documentation des passerelles

**Source de vérité** (décision d'Amen du 21 déc.) : la documentation officielle de chaque passerelle. **Avant de coder ou de corriger un appel à une passerelle, lire la page concernée de cette documentation ; ne jamais deviner un endpoint.** Si deux pages de la documentation se contredisent, le signaler et trancher par une preuve réelle, jamais par supposition.

| Passerelle | Documentation officielle |
|---|---|
| FedaPay | https://docs.fedapay.com/fr/api-reference/introduction |
| FeexPay | https://docs.feexpay.me/ (API v2) |
| PayDunya | https://developers.paydunya.com/doc/FR/http_json (facture, statut, webhook) et https://developers.paydunya.com/doc/FR/softpay (paiement direct ; ses exemples contiennent des coquilles : vérifier chaque nom de champ) |

**FedaPay — widget (Checkout.js)** : la page officielle Checkout.js demande d'autoriser le domaine du site dans le compte FedaPay ; **prouvé en réel le 21 déc. : le widget fonctionne sur un domaine jamais déclaré** (préversion Vercel). Ne pas ajouter cette exigence. À l'ouverture, `checkout.js` soumet un formulaire POST (`site_domain`, `public_key`, `environment`, `transaction[id]`…) à `https://checkout.fedapay.com` dans une iframe ; « Modèle V1::Account non trouvé » = clé publique non reconnue (voir les faits prouvés).

**FedaPay — capture directe (paiement sans redirection)** : `POST https://api.fedapay.com/v1/{mode}`, corps `{ "token": "<jeton de la transaction>", "phone_number": { "number": "<numéro>", "country": "<code pays>" } }`, `mode` = l'identifiant de la méthode dans notre table des capacités (`mtn_open`, `moov`, `sbin`, `mtn_ci`, `togocel`, `moov_tg`, `free_sn`). Vérifié dans le guide officiel « Gestion des collectes » (exemple `POST https://sandbox-api.fedapay.com/v1/METHODE_PAIEMENT`) et par l'intégration FedaPay existante d'Amen. **Attention** : la page de référence « Send payment to user » indique `/v1/transactions/{mode}` — ce chemin a répondu **HTTP 404 en réel** (21 déc., MTN et Moov Bénin). Le nouvel endpoint reste à prouver par un paiement réel. Un `mode` est un identifiant simple (`^[a-z0-9_]+$`), jamais le nom d'une autre ressource FedaPay (`payouts` surtout, qui est un débit) : refusé avant tout appel.

## FeexPay : décisions et faits prouvés (24 déc. 2026)

### Décisions d'Amen (24 déc.)

- **Hôte** : `https://api-v2.feexpay.me`, live uniquement (clés `fp_` ; une clé de test `test_` est refusée).
- **Deux méthodes d'initiation, déclarées en données** par couple (passerelle, stratégie) et **figées sur la transaction** :
  - **Méthode 1** (FedaPay) : création chez la passerelle, puis capture. La ligne est écrite après la création, avec l'`external_id`.
  - **Méthode 2** (FeexPay) : **un seul appel**, qui fait sonner le téléphone. La ligne est écrite **avant** l'appel, sans référence ; notre id de transaction part dans `callback_info` ; la référence est écrite dès la réponse. **Jamais de renvoi automatique**, même si le résultat est incertain.
- **`external_id` vide** : seulement en méthode 2, le temps d'obtenir la référence, et jamais sur une tentative `succeeded` (garanti par la base).
- **Référence manquante** : recherchée par `GET …/single/status/{notre id}?by=callback_info` à chaque passage du polling, à la réouverture et avant une nouvelle tentative. Elle n'est rattachée que si `callback_info`, montant, devise **et** boutique (celle du vendeur) correspondent ; sinon alerte Sentry et expiration normale. Le webhook ne rattache jamais rien : `webhook.ts` et `webhook-schemas.ts` ne changent pas.
- **Refus clair** : recherche par `callback_info` au bout de **3 s environ** (en réel, la transaction n'a été trouvée que 2 s après la réponse), puis `failed` si rien n'existe ; sinon la tentative reste en attente.
- **Clés refusées par la passerelle** (décision du 29 déc.) : un refus d'authentification (HTTP 401) de la demande de paiement passe la tentative **directement en `failed`**, sans recherche ni attente (rien n'a pu être créé), avec `failure_reason` = `unknown` (ce n'est pas une faute de l'acheteur). En plus de la ligne `gateway_anomaly`, alerte Sentry « Vendor keys refused by the gateway » avec la passerelle et l'identifiant de la clé du vendeur (`gateway_credentials.id`), jamais la clé : on doit pouvoir prévenir le vendeur. Un 403 n'est traité ainsi que s'il est prouvé qu'une passerelle l'utilise pour une clé refusée (jamais observé) ; un 401 à la **lecture** d'un statut ne clôt jamais une tentative.
- **Refus et référence retrouvée en même temps** (décision du 29 déc.) : le passage en `failed` après un refus n'est écrit que si la tentative est encore `pending` **et** sans référence, dans une seule écriture conditionnelle ; sinon la tentative est relue et la passerelle interrogée. Dans l'ordre inverse (échec déjà écrit, paiement retrouvé ensuite), voir la règle suivante.
- **Seule sortie de `failed`** (décisions du 30 déc., remplace « `failed` reste définitif ») : une tentative de **méthode 2** passée en `failed` **sans référence**, retrouvée par la recherche `callback_info`, passe à `succeeded` si le paiement est payé, ou à `processing` s'il est en attente **ou de statut inconnu** (décision du 31 déc. : un statut inconnu n'est jamais un échec ; elle redevient alors une tentative active ordinaire : polling selon le calendrier habituel, webhook pris en compte, expiration normale), uniquement sur la preuve d'un GET authentifié avec les 4 contrôles (`callback_info`, montant, devise, boutique), jamais sur la foi d'un webhook. Statut et référence sont écrits ensemble, en une seule écriture conditionnelle (`recoverFailedAttempt`). Alerte Sentry à chaque fois ; session déjà payée → traitement habituel du double paiement. **Aucune autre transition depuis `failed`** : seul un échec confirmé par la passerelle reste `failed`, avec sa référence et une alerte.
- **Revérifier avant toute décision irréversible** (décision du 31 déc., remplace la protection en mémoire du 30 déc.), toutes passerelles : rien n'est retenu en mémoire d'un passage à l'autre, car une autre instance Vercel ne le verrait pas ; on redemande à la passerelle juste avant de décider.
- **Succès prouvé mais non écrit** (décisions des 30 et 31 déc.), toutes passerelles : si l'écriture d'un succès authentifié échoue, le passage se termine en erreur (`SuccessNotRecorded`, alerte Sentry) sans synchroniser la session ; la tentative n'est pas expirée, même au dernier contrôle du polling (ce contrôle ne compte pas), et elle est revérifiée au passage suivant. L'acheteur voit « vérification en cours ». Un double paiement se compte sur les tentatives `succeeded`, pas sur le statut de la session.
- **Jamais de décision sur un GET plus ancien qu'un autre** (décision du 31 déc.), toutes passerelles : un statut payé l'emporte toujours sur une réponse « en attente » antérieure. Chaque vérification écrit la tentative **avant** son GET (`claimAttempt`, `claimActiveAttempts`, réservation du polling), ce qui change `updated_at`, tenu par la base. Une expiration n'est écrite que si `updated_at` n'a pas bougé depuis ; avant une nouvelle demande, s'il a bougé, les tentatives sont revérifiées une fois. **Limite acceptée** (décision du 31 déc.) : si cette seconde vérification est elle-même dépassée, la demande part ; la tentative reste active, le polling enregistre le paiement et le double paiement est signalé (décision du 9 déc.). Une recherche par `callback_info` qui répond « payé » vaut preuve : aucun autre GET ne la contredit.
- **Tentatives `failed` sans référence avant une nouvelle demande** (décision du 31 déc.) : celles de méthode 2 passées en `failed` dans les 30 dernières minutes sont recherchées par `callback_info`. Payée → `succeeded` et « déjà payé ». Une recherche qui répond « payé » vaut preuve même si une autre instance a déjà rattaché la référence en `processing` : le succès est enregistré, réponse « déjà payé » (décision du 31 déc.). En attente ou de statut inconnu → `processing`, sans bloquer la nouvelle demande. Reprise en échec, recherche impossible ou paiement non conforme → **aucune nouvelle demande**, réponse `{ verificationInProgress: true }` (HTTP 200, jamais une erreur qui inciterait à repayer). La règle du 8 déc. reste entière pour les tentatives **actives** : une tentative active invérifiable ne bloque jamais.
- **Garde-fou avant toute demande de paiement** (décision du 30 déc.), toutes passerelles : si la session contient déjà une tentative `succeeded`, rien n'est créé et la réponse est « déjà payé », même si la session n'a pas suivi. Vérifié juste avant l'appel ; si cette lecture échoue, rien n'est envoyé.
- **Après une reprise depuis `failed`** (décision du 30 déc.) : on utilise la ligne renvoyée par l'écriture conditionnelle, jamais une relecture.
- **Valeur inconnue d'une passerelle** (statut, code d'échec, méthode ; décision du 30 déc.) : transmise à Sentry et au journal seulement si elle a la forme d'un code (lettres, chiffres, tiret bas, 64 caractères au plus), sinon son empreinte (`codeOrFingerprint`, même sous-clé HKDF). Chiffres seuls, 4 chiffres à la suite et formes de clé ne sont pas des codes.
- **Lecture d'un paiement (statut et recherche)** : HTTP **200 exactement** (décision du 29 déc.) ; tout autre 2xx est refusé. Le 202 n'est accepté que pour la demande de paiement.
- **Tentative sœur sans référence** : recherche par `callback_info` **avant** de l'expirer (règle étendue par GET à toutes les tentatives sœurs le 31 déc.). Si un paiement est trouvé, il suit le chemin normal (vérification complète, puis double paiement enregistré et signalé s'il y a lieu).
- **Expiration d'une tentative de méthode 2 sans référence** : alerte Sentry.
- **Anciens numéros ivoiriens à 8 chiffres** : refusés en Direct, accepté par Amen le 28 déc. (10 chiffres depuis 2021).
- **XOF uniquement** en V1 pour FeexPay, contrôlé par nous **avant** l'appel. La devise est **obligatoire** dans le GET : absente → vérification refusée, avec alerte.
- **Notre id de transaction n'est jamais exposé au navigateur ni à l'acheteur** (au vendeur seulement), toutes passerelles confondues, avec un test de non-fuite. Dans la réponse du widget, l'id de la passerelle s'appelle `gatewayTransactionId`.
- **« Autre moyen de paiement »** s'affiche si la passerelle a un widget **ou une page hébergée** (PayDunya, décision du 31 déc.) ; il reste masqué pour FeexPay, et refusé côté serveur.
- **Méthode désactivée** : jamais proposée chez une passerelle qui n'a pas de widget.
- **Méthodes directes** (décision du 28 déc., remplace la décision 26) : MTN, Moov et Celtiis Bénin, TMoney et Moov Togo, MTN Côte d'Ivoire, soit 6 méthodes. **Toute méthode inscrite est ACTIVE par défaut, testée ou non** (règle du 9 déc. confirmée) : les paiements réels sur quelques méthodes prouvent l'architecture, le webhook ou le polling tranchent quelle que soit la méthode.
- **Méthodes à OTP** (Coris, BMO, Orange Burkina) : non inscrites, faute de mode utilisable (code saisi chez nous, sans redirection possible chez FeexPay). Coris et BMO restent accessibles par le widget FedaPay. **Le Burkina n'est pas dans la V1.**
- **Redirection de méthode** (Wave, Orange…) : dans S5, **en seconde tranche**, après le Direct. Brique générique, construite avec PayDunya le 31 déc. : le lien peut venir de la création, de la capture ou (à coder avec FeexPay) d'un appel unique ; l'URL est renvoyée au navigateur, avec la page de retour (elle ne croit rien, elle revérifie par GET) et la réouverture de la **même** URL. Méthodes (décision du 28 déc.) : Wave et Orange (Sénégal et Côte d'Ivoire), **Moov Côte d'Ivoire (`moov_ci`) et Yas Sénégal (`free_sn`)**, toutes actives par défaut ; les règles de numéro du Sénégal (+221) arrivent avec elles. Chaque essai est décrit à Amen et autorisé avant d'être lancé.
- **URL de paiement d'une redirection** (décision du 28 déc.) : bloquée si elle est absente, mal formée ou non HTTPS. Domaine absent de la liste des domaines connus (en données, par méthode) : **redirection quand même**, avec une alerte dans le journal par méthode (passerelle, méthode, domaine), pour mettre la liste à jour.
- **URL de paiement dans une réponse Direct** (décision du 28 déc.) : jamais suivie, journalisée comme réponse inattendue (passerelle, méthode, code HTTP, sans donnée personnelle).
- **Journal par méthode** (décision du 28 déc.), toutes passerelles : toute erreur ou réponse inattendue (refus, résultat incertain, GET en échec, statut illisible, code d'échec inconnu, méthode rapportée inconnue) écrit une ligne `gateway_anomaly` (`lib/payments/gateway-journal.ts`) avec la passerelle, le code de méthode, le code HTTP et le code d'erreur de la passerelle, sans aucune donnée personnelle. But : diagnostiquer une méthode précise avec le vendeur ou l'acheteur du pays concerné.
- **Webhook FeexPay** : aucune URL utile n'y est branchée (28 déc.). Pour l'essai du webhook, Amen y mettra l'adresse de la préversion quand elle lui sera donnée.
- **Causes d'échec** : voir le tableau ci-dessous.

### Faits prouvés en réel (24 déc.)

- `POST /api/transactions/public/requesttopay/mtn` : HTTP **202** en 2,6 s, `status: "PENDING"`, `reference` et `callback_info` renvoyés. Numéro attendu **avec l'indicatif** (229 + 10 chiffres).
- `GET /api/transactions/public/single/status/{référence}` : `reference`, `amount` (montant demandé ; 102 F débités pour 100), `currency`, `shop`, `callback_info`, `status`, `reason`. La recherche `?by=callback_info` fonctionne.
- **Référence inconnue : HTTP 404 avec `status: "FAILED"` et `code: "NOT_FOUND"` dans le corps.** Ne **jamais** lire ce `FAILED` comme un échec de paiement : le statut n'est lu que sur un HTTP 200 dont la référence correspond.
- Clé bloquée : HTTP 401 `API_KEY_BLOCKED`.
- Clé invalide (29 déc.) : HTTP 401 `INVALID_API_KEY`, à la création comme à la recherche par `callback_info`.
- **Paiement complet via SioPay** (29 déc., MTN Bénin, 100 F) : `succeeded` 12 s après l'appel, page ouverte (elle fait vérifier le statut par GET toutes les 5 s).
- **Webhook** (29 déc., MTN Bénin, deux paiements de 100 F) : un seul webhook par paiement réussi, reçu environ 14 s après l'appel ; la référence du paiement est au premier niveau du corps, dans `reference` (seul champ lu, le reste du corps n'est pas observé). Onglet fermé, il a conclu seul le paiement (`status_written`). FeexPay accepte une adresse avec paramètre d'URL (contournement Vercel de la préversion). Un webhook arrive aussi en cas d'échec (500 000 F, solde insuffisant, 13 s après l'appel).
- **Référence perdue retrouvée par le polling seul** (29 déc., MTN Bénin, 100 F, page fermée, référence effacée à la main en préversion) : le cron l'a retrouvée par `callback_info` et a conclu `succeeded` au premier passage après la validation.
- Une demande avec un numéro sans indicatif est acceptée, puis échoue avec `PAYER_NOT_FOUND`.
- Réponse `free_sn` (vue par Amen, rapportée le 28 déc.) : HTTP **201**, `state: "Paying"`, `order_id` = `reference` (même valeur), `payment_token`, `payment_url` sur un domaine tiers (`mm-webpayment.bizao.com`), `user_msisdn`. **`user_msisdn` est une donnée personnelle** : jamais journalisée, ni rapportée, ni envoyée à Sentry.

#### Codes d'échec FeexPay

| `reason` | Origine | `failure_reason` SioPay |
|---|---|---|
| `PAYER_NOT_FOUND` | observé en réel le 24 déc. (MTN Bénin, numéro sans indicatif) | `invalid_number` |
| `LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED` | observé en réel le 29 déc. (MTN Bénin, 500 000 F, solde insuffisant : aucune demande sur le téléphone, échec connu 12 s après l'appel) | `insufficient_balance` (décision d'Amen du 29 déc.) ; le code couvre aussi un plafond atteint, le message du checkout (S7) dira « solde insuffisant ou plafond atteint » |
| `COULD_NOT_PERFORM_TRANSACTION` | observé en réel le 29 déc. (MTN Bénin, demande refusée sur le téléphone, connue 4 min 13 après) | `unknown`, code connu donc sans alerte : trop vague pour `user_cancelled` (décision d'Amen du 29 déc.) |

## PayDunya : décisions et faits prouvés (31 déc. 2026)

### Décisions d'Amen (31 déc.)

- **PayDunya intègre la V1** : XOF seulement, live seulement (clé privée `live_private_…`, une clé `test_` est refusée), Bénin, Togo, Côte d'Ivoire, Sénégal. Burkina et Mali hors V1. S5, tranche 1 = PayDunya complet ; tranche 2 = redirections de FeexPay, sur la même brique.
- **Méthode 1**, comme FedaPay : la facture est créée, son token est notre `external_id`, puis on capture. Aucune ligne sans référence.
- **Trois parcours** : **Direct** (SoftPay fait sonner le téléphone, ou USSD) ; **lien renvoyé par la capture** SoftPay (Wave, Djamo, Orange Sénégal) ; **page de la facture** (méthodes à OTP, et « Autre moyen de paiement »). SioPay ne saisit **jamais** un OTP, un code PIN ni une carte. En Direct, le lien de la facture n'est jamais donné à l'acheteur.
- **`cancelled`** (abandon ou expiration de la facture) est traité comme « en attente », sans alerte, **jamais `failed`** : la tentative expire à notre dernier contrôle, et un webhook tardif « completed » est toujours enregistré.
- **Montant** : `total_amount_without_fees` comparé à notre montant, en valeur numérique (200 = "200.00"). Absent, illisible ou différent → statut invérifiable, avec alerte. La réponse ne contient pas la devise : XOF est contrôlé sur notre ligne et avant l'appel.
- **Identifiants** : `gateway_method_code` = la valeur de `channels`. Pas de colonne de plus : l'adaptateur remplace « _ » par « - » dans la méthode rapportée. Méthode non reconnue → une ligne de journal, sans alerte Sentry ni effet sur le paiement. `payment_method` est `null` tant que l'acheteur n'a pas choisi : normal.
- **`channels` est toujours envoyé** : le seul canal de la méthode choisie chez nous ; pour « Autre moyen de paiement », les moyens actifs du pays de l'acheteur, jamais une méthode désactivée ni un pays hors V1. SioPay ne dépend jamais de ce que le vendeur a coché.
- **Orange Sénégal** : `url` (QR code) sur ordinateur, lien d'application sur mobile, le QR code restant accessible en secours. L'ancien appel SoftPay `orange-money-senegal` (OTP) n'est **jamais** utilisé.
- **Capture en échec** : HTTP 403 ou 422 = refus, l'acheteur est prévenu aussitôt, la tentative **reste active**, ligne `gateway_anomaly`. `success: false` en HTTP 200 = incertain : le GET décide, jamais de renvoi. En redirection, sans lien utilisable l'acheteur est aussi prévenu aussitôt : il n'a rien à ouvrir.
- **Clés refusées** (code `1001`, en HTTP 200) : traité comme le 401 (alerte vendeur ; à la capture, tentative `failed` tout de suite).
- **Liens de paiement** : conservés dans `transaction_payment_links`, réservée au serveur. Réouverture : un GET d'abord, puis le **même** lien, jamais une nouvelle demande.
- **Page de retour** (`/checkout/{session}/return`) : elle ignore les paramètres de l'URL et fait revérifier par GET. La page de départ reste sur « vérification en cours », sans inciter à repayer ; « Choisir un autre moyen » reste possible.
- **Webhook** : `callback_url` envoyée avec chaque facture (rien à configurer chez le vendeur). Corps `application/x-www-form-urlencoded`, 64 Ko au plus ; seul `data[invoice][token]` est lu.
- **Jamais journalisés, stockés ni envoyés à Sentry** : `hash` (dérivé de la clé principale), `customer`, `receipt_url`, messages libres, liens de paiement. Le nom de l'acheteur, exigé par SoftPay, est transmis et jamais conservé.
- **MTN Bénin** : inscrite mais **désactivée** (« indisponible chez PayDunya, constaté le 31 déc. »). Toutes les autres méthodes inscrites sont actives. Exclus : paiement par compte PayDunya, carte par SoftPay, `OTPCODE`.

### Méthodes inscrites (migration 0044)

| Parcours | Méthodes (`channels`) |
|---|---|
| Direct | `mtn-benin` (désactivée), `moov-benin`, `celtiis-cash`, `t-money-togo`, `moov-togo`, `mtn-ci`, `moov-ci`, `free-money-senegal` (Yas), `expresso-sn` |
| Lien de la capture | `wave-senegal`, `wave-ci`, `orange-money-senegal`, `djamo-sn`, `djamo-ci` |
| Page de la facture | `orange-money-ci`, `wizall-senegal` |

L'appel SoftPay et les noms de champs de chaque méthode sont une liste fermée dans `lib/payments/gateways/paydunya/config.ts` : aucune donnée ne peut mener à un autre appel.

### Faits prouvés en réel (31 déc., trois paiements de 200 F)

- **Wave Sénégal** (lien SoftPay) : `completed`, retour automatique chez nous. **Orange Sénégal** par la page de la facture (QR code, sans OTP) : `completed`. **Orange Sénégal** par le lien d'application ouvert sur le téléphone : `completed` 1 min 09 après la création, retour automatique.
- 200 F débités à chaque paiement : les frais sont prélevés **au marchand** sur ce compte.
- Création en 0,35 à 0,57 s : `response_code: "00"`, `response_text` = `https://payment.paydunya.com/payment/<token>`. GET : `total_amount` 200 (nombre), `total_amount_without_fees` "200.00" (texte), `custom_data` renvoyé, `mode: "live"`, **aucune devise**.
- Toute erreur de facture arrive en **HTTP 200** : clés fausses `1001`, montant inférieur à **200 F** `4003`, token inconnu `4004`.
- SoftPay : numéro invalide HTTP 403 ; MTN Bénin « momentanément indisponible » HTTP 422 ; la facture reste `pending`.
- Une facture expire à **30 min** ; elle passe `cancelled` quelques minutes plus tard.
- Appels acceptés depuis une IP dynamique, sans liste blanche.
- Orange Sénégal : `url` est présente dans les trois réponses ; `om_url` et `maxit_url` identiques.

### Reste à prouver

Direct (téléphone qui sonne) sur toute méthode ; Côte d'Ivoire et Togo ; Djamo, Wizall, Expresso ; webhook réel ; appels depuis Vercel ; effet d'une méthode non cochée par le vendeur ; adresse envoyée à Moov Togo (« Togo », nous n'en avons pas d'autre) ; lien Maxit à usage unique (soupçonné) ; montants quand **les frais sont à la charge de l'acheteur**.

## Paiements : règles prouvées (8 déc. 2026)

Établies par un spike contre l'API FedaPay **live** (aucune hypothèse de doc) et appliquées dans `lib/payments/checkout-payment.ts`, `lib/payments/gateways/fedapay/`, `app/api/checkout/[sessionId]/payment/`. Ne pas assouplir une règle sans refaire la preuve contre l'API réelle.

### Faits prouvés sur FedaPay

- Le widget s'ouvre sur une transaction créée côté serveur avec `transaction.id` **seul**. Avec `amount` en plus, il ignore l'id, passe en mode création et échoue (« Opération non autorisée » puis « Description doit être rempli(e) »).
- Le widget affiche le montant serveur + les frais acheteur (100 → « PAYER 102 CFA »).
- `merchant_reference` et `custom_metadata` reviennent tels quels au GET.
- Une `merchant_reference` déjà utilisée sur le compte est refusée : HTTP 400, `errors.merchant_reference` = « n'est pas disponible ».
- `payment_token` n'existe qu'à la réponse de création (valable 24 h) ; le GET le renvoie à `null`.
- Sur une transaction payée **ou** expirée, le widget affiche « Opération non autorisée » sans les distinguer ; `onComplete` renvoie `reason` = `DIALOG DISMISSED` et une transaction `null`.
- Fermer le widget sans payer ne change pas le statut : la transaction reste `pending`, rouvrable et payable. `updated_at` change à l'ouverture du widget : ce n'est **pas** un signal.
- `onComplete.reason` vaut `CHECKOUT COMPLETE` ou `DIALOG DISMISSED`.
- L'objet `onComplete` contient des données personnelles (`metadata.paid_customer` : nom, prénom, e-mail).
- `last_error_code` vaut `API_ERROR` sur **toutes** les transactions — approuvées, en attente, annulées (8 et 21 déc.) : ce n'est **pas** un code d'échec. `normalizeFedaPayFailureReason` le traite comme absent, le statut sert alors de repli.
- **Solde insuffisant** (21 déc., MTN Bénin, capture directe, transaction 115052500) : webhook `name = "transaction.canceled"`, `entity.status = "canceled"`, `entity.last_error_code = "INSUFFICIENT_FUND_ERROR"`. La tentative est passée en `failed` en 7 s, la session est restée ouverte. Ce code est désormais classé `insufficient_balance` (à l'époque : `unknown`, code non reconnu — la ligne en base n'est pas corrigée à la main).
- **Régénérer les clés** dans le tableau de bord FedaPay remplace la **paire entière** (21 déc.) : l'ancienne clé publique cesse de fonctionner (le widget affiche « Modèle V1::Account non trouvé »), l'ancienne clé secrète renvoie HTTP 401.
- **Transactions jamais présentées à un opérateur** (`mode` null) : 6 sont restées `pending` chez FedaPay plus de 3 h après leur création (21 déc.) ; deux GET à 2 minutes d'écart n'ont rien changé. **Corrigé le 22 déc. : FedaPay les fait expirer au bout de 24 h** — 115051477 (widget) est passée expirée chez FedaPay exactement 24 h après sa création (22 déc. 13:17 UTC), enregistrée chez nous `failed` + `operator_timeout` alors que sa session était déjà payée (`reussie`). 24 h est bien trop long pour nous : notre polling les clôt (`expired` après N vérifications, ~30 min).
- **Annulation sur le téléphone** (21 déc., MTN Bénin) : une demande MTN annulée sur le téléphone **reste validable chez l'opérateur**, puis FedaPay la passe `canceled` au bout d'environ 5 min, sans aucun GET de notre part — 115052917 : créée 15:42:10, `canceled` à 15:47:18, webhook livré, notre base passée `failed` à 15:47:20. Le payload contient `metadata.expire_schedule_jobid`. **L'hypothèse « FedaPay ne verrait l'annulation qu'au moment du GET » est RÉFUTÉE.**
- **Annulation constatée juste après un GET** (22 déc., MTN Bénin, capture directe, demande laissée sans réponse sur le téléphone) — observations, cause non établie :
  - 115074753 : créée 18:20:23 UTC, restée `pending` 34 min (aucun polling, cron pas encore lancé) ; premier GET du cron vers 18:54:01 (lisait encore `pending`) ; webhook `transaction.canceled` reçu à 18:54:05, soit environ **4-5 s après ce premier GET** ; notre base `failed` à 18:54:07 (revérification différée).
  - 115075444 : créée 18:57:25 ; GET du polling à +1, +2, +3 min (`pending` à chaque fois, rien ne change) ; GET de +5 min à 19:03:00 (`pending`) ; notre base `failed` (`unknown`) à 19:03:06 par la voie webhook (événement `payment_failed` à 19:03:06,9), soit environ **6 s après ce GET** et 5 min 40 après la création.
  - Avec 115052917 (21 déc. : `canceled` 5 min 08 après la création, sans aucun GET) : la demande MTN expire vers 5 min ; FedaPay l'enregistre parfois seul (115052917), parfois seulement juste après un GET postérieur à cette échéance (115074753 : 34 min). Les GET d'avant l'échéance (115075444, +1 à +3 min) ne déclenchent rien. Hypothèse « FedaPay constate l'expiration de l'opérateur au GET quand son propre job ne l'a pas fait » : **compatible, non prouvée**. Sans conséquence pour nous : polling et webhook couvrent les deux cas.
- **Raté inexpliqué** (21 déc., 115052249) : passée `canceled` à 15:22:52 (`last_error_code = "API_ERROR"`), webhook `transaction.canceled` livré à 15:22:54 et acquitté en 200, mais notre base est restée `processing` (le même webhook renvoyé à 16:07 depuis le tableau de bord l'a bien passée `failed`). Cause non établie : timing (GET de vérification lisant encore `pending`) ou erreur avalée (Sentry était muet sur Vercel). Le journal `webhook_decision` (décision du 21-22 déc.) est là pour trancher au prochain cas.

- **Solde insuffisant en capture directe** (22 déc., MTN Bénin, 115073300 et 115073312) : la capture (`POST /v1/mtn_open`) répond **HTTP 200**, corps `{ "v1/payment_intent": { status: "pending", last_error_code: null, … } }`, sans aucune erreur ; FedaPay passe la transaction en `canceled` + `INSUFFICIENT_FUND_ERROR` **environ 2 s plus tard**. La cause n'est **jamais** connue dans la réponse de capture, seulement par GET ou webhook (la capture est donc à juste titre classée « en attente de confirmation »).
- **Refus rapide = deux webhooks rapprochés** (22 déc.) : FedaPay envoie `transaction.created` puis `transaction.canceled` environ 3 s plus tard. Avec l'ancien anti-rafale, le `canceled` était jeté (115073220, 16:46:29, journal `webhook_decision` → `throttled`) — raison de la décision du 22 déc. (anti-rafale sans perte de signal).

#### Codes d'échec FedaPay observés

À compléter à chaque nouveau code réel (correspondance dans `FEDAPAY_FAILURE_CODES`, `lib/payments/gateways/fedapay/config.ts`).

| `last_error_code` | Statut FedaPay | Méthode | Date | Transaction | `failure_reason` SioPay |
|---|---|---|---|---|---|
| `INSUFFICIENT_FUND_ERROR` | `canceled` | MTN Bénin (`mtn_open`), capture directe | 21 déc. 2026 | 115052500 | `insufficient_balance` |
| `API_ERROR` (pas un code d'échec) | `canceled` (annulée sur le téléphone) | MTN Bénin (`mtn_open`), capture directe | 21 déc. 2026 | 115052249 | `unknown` (repli sur le statut) |
| `INSUFFICIENT_FUND_ERROR` | `canceled` | MTN Bénin (`mtn_open`), capture directe | 22 déc. 2026 | 115064773 | `insufficient_balance` (enregistré ainsi en réel, après le correctif) |

- `GET /v1/transactions` (liste) est obsolète (HTTP 400) ; la liste passe par `/v1/transactions/search`, qui **ignore** `merchant_reference`, `q` et `query` (renvoie tout le compte). Retrouver une transaction par référence : `GET /v1/transactions/merchant/{merchant_reference}` (404 si inconnue).
- Le widget préremplit e-mail et téléphone (modifiables par l'acheteur) et ne redemande pas nom/prénom s'ils ont été fournis à la création.
- `DELETE /v1/transactions/{id}` supprime une transaction `pending` (HTTP 200, puis GET → 404). **Non utilisé** : option seulement.

### Obligations et interdits

1. **Ordre d'initiation (méthode 1, ex. FedaPay ; la méthode 2 est décrite dans la section FeexPay)** : générer notre id de transaction en mémoire → appeler la passerelle (montant lu dans **notre** base, `merchant_reference` = notre id, infos client) → insérer la ligne avec les **deux** identifiants via `upsertTransaction`. Jamais de ligne avec `external_id` vide. Jamais de montant fourni par le navigateur.
2. **Crash entre l'appel passerelle et l'insertion** (ex. session close entre-temps, trigger 0018) : `AttemptNotRecordedError` + Sentry avec notre id et l'`external_id`, rien d'autre.
3. **`merchant_reference` en double** : erreur classée (`DuplicateMerchantReferenceError`), aucune ligne créée, **jamais** de nouvel essai avec la même référence.
4. **Token de paiement** : gardé en mémoire dans la requête de création. Jamais stocké en base, jamais loggé, jamais envoyé au navigateur.
5. **Réponse widget au navigateur** : uniquement l'id de transaction passerelle (`gatewayTransactionId`), la clé **publique** du vendeur (lue dans ses `gateway_credentials`, jamais une variable d'environnement globale) et l'`environment`, **toujours `live`**, fixé par le serveur (décision d'Amen du 21 déc. : SioPay ne construit jamais pour la sandbox) — le navigateur ne le choisit jamais. Ni montant, ni description, ni token. Ne **jamais** passer `amount` ni `description` au widget.
6. **Une session porte plusieurs tentatives ; ne jamais bloquer une nouvelle tentative parce qu'une précédente est pending ; vérifier par GET avant de créer ; rouvrir ≠ réessayer ; double clic neutralisé par `attempt_key` ; le double paiement se détecte et se signale.** Concrètement :
   - **Cause d'échec transmise** (décision d'Amen du 22 déc.) : toute réponse `new_attempt_required` qui concerne une tentative `failed` inclut `failureReason`, avec la **valeur normalisée seulement** (`insufficient_balance`, `operator_timeout`, `user_cancelled`, `invalid_number`, `unknown`), jamais le texte de la passerelle ; aucune pour une tentative `expired`. Les messages par cause viennent en S7 ; la page de test affiche la valeur brute.
   - **Rouvrir** (`reopenPayment`, `POST .../payment/reopen`) ne crée **jamais** de tentative. Tentative terminale chez nous → aucun appel sortant (`succeeded` → « déjà payé » ; `failed`/`expired` → « nouvelle tentative requise »). Sinon GET : `pending` → la **même** transaction ; `approved` → « déjà payé », session `reussie` ; échec/expirée → « nouvelle tentative requise ».
   - **Nouvelle tentative** (`startNewAttempt`, `POST .../payment/attempts`, `attemptKey` obligatoire) : toujours possible tant que la session est `ouverte` et avant `expires_at`, même si une tentative précédente est `pending`/`processing` (changement de méthode ou de numéro pendant qu'une push MoMo attend, retry après échec). Avant de créer : GET de **chaque** tentative active ; **tous** les résultats sont enregistrés avant de répondre (décision d'Amen du 29 déc. : deux tentatives payées sont toutes deux `succeeded` et signalées, jamais expirées comme sœurs) ; si l'une est `approved` → session `reussie`, aucune création. Sinon nouvelle tentative, nouvelle `merchant_reference`. Une tentative précédente **invérifiable** (montant différent, statut inconnu, passerelle injoignable) ne bloque **jamais** la nouvelle : on crée la nouvelle et on signale l'ancienne (log structuré `unverifiable_previous_attempt` + Sentry warning : id de session, notre id, `external_id`).
7. **Double envoi d'un même clic** : le navigateur génère une `attempt_key` par clic « Payer » et la renvoie telle quelle si ce clic part deux fois. Même instance : une seule création chez la passerelle. Deux instances : le perdant est rejeté par l'index unique `(session_id, attempt_key)` (migration 0030), sa transaction passerelle orpheline est signalée à Sentry (nos deux ids) et expire seule — le `DELETE` passerelle n'est **pas** intégré.
8. **Paiement sur une tentative déjà close** (expirée chez nous) : **enregistré** et **signalé** (log structuré `payment_on_closed_attempt` + Sentry avec notre id et l'`external_id`), jamais ignoré, jamais un succès silencieux.
   **Double succès dans une session** : les deux tentatives sont enregistrées, la session passe en `reussie` **une seule fois**, la seconde est signalée (log structuré `double_payment_on_session` + Sentry : id de session, nos ids, `external_id`s). Le paiement tardif suit strictement les machines à états S3.
   **Tentatives sœurs d'une session payée** (décision d'Amen du 31 déc., modifie celle du 21-22 déc. : plus d'expiration immédiate) : dès qu'une tentative passe `succeeded` (session `reussie`), les **autres** tentatives actives sont rendues dues tout de suite (`checkSiblingsNow`), et le passage suivant du polling interroge la passerelle **juste avant** d'expirer chacune (GET, ou recherche par `callback_info` sans référence). Payée → `succeeded` et double paiement signalé ; en attente → `expired` (journal `sibling_expired_by_polling`) ; écriture en échec ou réponse inexploitable (dont un paiement retrouvé mais non conforme, décision du 31 déc.) → pas expirée, revérifiée ensuite (l'arrêt au 7e contrôle reste valable si la passerelle ne répond jamais). Une sœur déjà terminale n'est pas touchée.
9. **Fermeture du widget** : le navigateur envoie seulement un déclencheur. Ne lire ni `transaction_id` ni `transaction_status` de `onComplete`, ne jamais logger ni envoyer cet objet au serveur. Le serveur re-vérifie par GET et décide seul. Une fermeture ne passe **jamais** la session en `abandonnee` (elle expire par son propre délai).
   **Retour à l'étape 1 sans perdre la session** (décision d'Amen du 21 déc.) : la page de test — et plus tard le vrai checkout — permet de revenir à l'étape 1 pour changer de numéro ou de pays : **même session**, mise à jour du téléphone et du pays, nouvelles tentatives ; les tentatives déjà créées restent attachées à la session. L'identité (e-mail) ne change pas.
10. **Côté navigateur** : comparer `reason` aux constantes `FedaPay.CHECKOUT_COMPLETED` / `FedaPay.DIALOG_DISMISSED`, jamais aux chaînes en dur.
11. **`getTransactionStatus`** : compare le prix à `amount` (jamais `amount_debited`) et la devise ; lit `last_error_code` **uniquement** si le statut est un échec ; ne journalise jamais l'objet passerelle brut (ids, statut, code d'erreur classé seulement).
12. **Aucun frais calculé ni affiché par SioPay** : pas de pourcentage, pas de calcul de frais ; les frais acheteur sont ceux que la passerelle affiche elle-même.

### Polling autonome (S4)

Le webhook n'est qu'un signal qui peut ne jamais arriver : chaque tentative active est re-vérifiée côté serveur (`lib/payments/polling.ts`, `POST /api/cron/poll-payments`), sans dépendre du navigateur ni du webhook.

- **Déclencheur** : pg_cron + pg_net (Supabase), un appel par minute. **En production : activé à la fusion de S4 dans `main`, le 23 déc. à 11:21 UTC** (job `siopay-poll-payments`, sans en-tête de contournement : `app.siopay.io` n'est pas protégé). Exception décidée par Amen le 22 déc. : preuve préalable sur la **branche de préversion**, cron lancé puis arrêté (voir « Preuve du 22 déc. » ci-dessous). Extension par migration (0039) ; le job et ses secrets Vault sont créés à la main dans chaque environnement, jamais par migration. Inngest le remplacera en S10 en appelant les mêmes fonctions (`pollDueAttempts` / `pollAttempt`), sans nouvelle conception.
- **Secret jamais versionné** : la valeur vit dans le Vault Supabase (lu par pg_cron par son nom) et dans la variable Vercel `CRON_SECRET` ; aucune migration ni fichier du dépôt ne la contient. L'endpoint la compare en temps constant ; secret absent ou faux → 401.
- **Cadence tenue en base, pas en mémoire** : `transactions.next_poll_at` / `poll_count` (migration 0031). Avant son GET, une exécution **réserve** la tentative en repoussant `next_poll_at` par compare-and-swap (`.select('id')` + `data.length`, jamais `count`) ; une exécution concurrente obtient 0 ligne et passe. L'anti-rafale en mémoire (`recentChecks`) n'est pas la cadence du polling.
- **N = 7** vérifications à ~1, 2, 3, 5, 10, 15, 30 min après la création ; un GET en échec (passerelle injoignable) **compte** dans N. Une échéance dépassée (déclencheur en panne) est replanifiée à partir de maintenant, jamais dans le passé.
- **Arrêt** : dès un statut définitif ; sinon, au 7e essai, `pending`/`processing` → `expired`, sauf si une autre vérification a eu lieu depuis le GET (31 déc. : on redemande au passage suivant). Une tentative `expired` n'est plus jamais sélectionnée : **seul un webhook tardif** peut la débloquer (`late_webhook_*`).
- **Indispensable** : FedaPay ne fait expirer une transaction jamais présentée à un opérateur qu'au bout de **24 h** (corrigé le 22 déc., 115051477) — seul notre polling la clôt chez nous dans un délai utile.
- **Preuve du 22 déc. (branche `iepwcerwpjsfmwkqofgx` → préversion Vercel, `x-vercel-protection-bypass` lu dans le Vault)** : job lancé à 18:53:35 UTC, arrêté (`cron.unschedule`) à 21:10:25 ; 137 exécutions `succeeded`, 137 réponses HTTP 200, aucune avec `errors` > 0. Tentative 115075463 (widget ouvert puis fermé sans paiement, créée 18:58:21) : vérifications aux passages de 19:00 (+1), 19:01 (+2), 19:02 (+3), 19:04 (+5), 19:09 (+10), 19:14 (+15), puis `expired` à 19:29:02 (+30, `poll_count` = 7, résumé `"expired":1`). Échéance en retard (115074753, jamais vérifiée pendant 33 min) : vérifiée au premier passage, alerte `payment_polling_late` émise, replanifiée à partir de maintenant. **Non prouvé en réel** : l'expiration sans GET d'une tentative active d'une session `reussie` (`sibling_expired_by_polling`) — aucune tentative de ce type n'existait (115051477 était déjà `failed`) ; couvert par `siblings.integration.test.ts`.
- **Toutes les tentatives actives de toutes les sessions** sont vérifiées, pas seulement la plus récente d'une session, **y compris celles d'une session déjà `reussie`** (décision d'Amen du 31 déc., remplace l'expiration sans GET du 21-22 déc.) : `pollAttempt` est le seul endroit qui expire une tentative, toujours après un GET (règle 8).
- **Pas de revérification après un webhook, pas de contrôle tardif** (décision d'Amen du 21-22 déc., options 7 et 8 rejetées) : une tentative `expired` n'est **jamais** revérifiée par le polling ; seul un webhook tardif la débloque (règle de S3, confirmée).
- **Sentry Crons** : **un seul moniteur au total**, slug `poll-payments` (quota du forfait gratuit : 1) — **désactivé (Disable) le 21 déc., à réactiver À LA MAIN à la fusion** (liste « Avant fusion de la PR n° 2 ») —, check-in **en production seulement** (`VERCEL_ENV === 'production'`) — jamais depuis un serveur local, une préversion ou un test. Alerte si l'échéance due la plus ancienne a plus de 10 min de retard (log `payment_polling_late` + Sentry). **Check-in de fin envoyé avant la réponse** (correctif du 23 déc., PR n° 4) : `withMonitor` ne fait que mettre en file le check-in `ok` / `error`, et sous Turbopack (build de production de Next 16) le SDK n'ajoute pas l'envoi après réponse aux routes — Vercel suspend la fonction et le check-in est perdu (constaté : tous restés `in_progress`). La route attend donc `Sentry.flush(2000)` (dans un `finally`, en production seulement). **Prouvé le 23 déc.** : depuis le déploiement du correctif, moniteur en « ok » et check-ins verts chaque minute (environnement `vercel-production` ; l'ancien environnement « production » du moniteur est supprimé).
- **L'expiration des sessions** passera par le même endpoint et le même moniteur, jamais par un second moniteur.

### Webhook FedaPay : format

- **Journal de décision** (décision d'Amen du 21-22 déc.) : **une ligne `webhook_decision` par webhook reçu** — passerelle, id passerelle (`externalId`, **seulement si la référence est reconnue dans notre base** ; sinon `externalId` null et une empreinte à clé `externalIdHash` (sous-clé dérivée de `ENCRYPTION_KEY` par HKDF, étiquette propre à cet usage, décision du 30 déc.), journal et alerte `rate_limited` compris : n'importe qui peut poster un numéro de téléphone comme référence — décision d'Amen du 29 déc.), nom d'événement (copié, assaini, jamais lu pour décider), décision : `ignored_unknown` / `ignored_terminal` / `throttled_deferred` (freiné, une revérification programmée) / `throttled_coalesced` (freiné, une revérification déjà programmée) / `rate_limited` (seuil de la route, décision du 22 déc.) / `verified_unchanged` / `status_written` / `error` (avec le **nom** de l'erreur seulement, ex. `UnverifiableStatus`, `InvalidTransition`, `TypeError`). Une **seconde ligne** donne l'issue de la revérification différée : `deferred_status_written`, `deferred_unchanged`, `deferred_ignored_terminal`, `deferred_ignored_unknown`, `deferred_throttled` (un autre GET vient d'avoir lieu), `deferred_error`. Jamais de payload ni de donnée personnelle. `verifyAndFetchStatus` et `handleGatewayWebhook` renvoient une issue explicite (`decision`), jamais `null`.
- **Webhooks tardifs** (décision d'Amen du 21-22 déc.) : ils continuent de mettre à jour les tentatives, même celles d'une session payée — `expired` → `succeeded` / `failed` après GET authentifié (prouvé en réel le 21 déc. sur 115052249) ; `succeeded` = double paiement, enregistré et signalé (règle 8).
- **Réponse toujours 200**, sans exception — événements non suivis, corps illisible, erreur, et **rate limiting compris** (décision d'Amen du 22 déc., voir « Sécurité », règle 2) — pour que FedaPay ne considère jamais le point de terminaison comme en panne (FedaPay attend un 2xx et réessaie jusqu'à 9 fois sinon — doc webhooks). Seuil : 600/min par IP, compteur en mémoire par instance (`consumeRateLimit`, `lib/rate-limit.ts`), à porter tel quel sur Upstash en S17.
- **SioPay ne dépend jamais des événements cochés par le vendeur** (décision d'Amen du 22 déc.) : on ne peut pas garantir ce qu'il cochera ; l'architecture reste correcte **quels que soient les événements cochés — tous, certains, aucun, ou aucun webhook configuré** (le polling suffit seul). Le nom d'événement n'est jamais lu pour décider. Liste exhaustive des événements `transaction.*` de la [doc FedaPay « Webhooks and Events »](https://docs.fedapay.com/en/integration-api/webhooks) : `transaction.created`, `transaction.approved`, `transaction.declined`, `transaction.canceled`, `transaction.transferred`, `transaction.updated`. Ce qui se passe chez nous pour chacun (prouvé par les tests de résilience, `webhook.integration.test.ts`) :

  | Événement | Recommandé | Ce que fait SioPay à sa réception |
  |---|---|---|
  | `transaction.approved` | **Oui** | GET authentifié → statut final écrit (`status_written`) |
  | `transaction.declined` | **Oui** | GET authentifié → statut final écrit |
  | `transaction.canceled` | **Oui** | GET authentifié → statut final écrit (solde insuffisant, annulation sur le téléphone) |
  | `transaction.transferred` | Non | tentative déjà `succeeded` chez nous → `ignored_terminal`, aucun appel sortant |
  | `transaction.created` | Non | référence souvent pas encore en base → `ignored_unknown`, aucun appel sortant ; sinon un GET qui ne change rien |
  | `transaction.updated` | Non | un GET par tentative active, borné par l'anti-rafale (5 s) — appels en plus, jamais d'erreur |
  | aucun webhook | — | le polling seul résout la tentative (`pollAttempt`) |

  **Recommandation aux vendeurs** (jamais une condition de fonctionnement) : « Dans votre tableau de bord FedaPay (mode Live), créez un webhook avec l'URL fournie par SioPay. Nous vous recommandons de cocher `transaction.approved`, `transaction.declined` et `transaction.canceled` pour limiter les appels inutiles ; SioPay fonctionne aussi avec tous les événements, ou sans webhook. Ajoutez ce webhook en plus de vos webhooks existants, sans les modifier. »
- **Limite connue, acceptée en l'état** (22 déc.) : une tentative sœur passée en `expired` (après un GET depuis le 31 déc.) n'est plus suivie **que par le webhook** (le polling ne revérifie jamais une tentative `expired`). Si le vendeur n'a pas coché `transaction.approved` (ou n'a aucun webhook) et que l'acheteur valide tard l'ancienne demande sur son téléphone, ce paiement — un double paiement — **n'est pas détecté**. Cas rare.
- **Format prouvé par de vrais paiements** (21 déc. : 115051345, 115051946, 115052500) : `{ name, object: "transaction", entity: { id, reference, status, last_error_code, mode, metadata… } }`, `name` = `transaction.<événement>` (ex. `transaction.canceled`). **L'id à extraire est bien `entity.id`.** Seul l'id est extrait (`lib/payments/gateways/fedapay/webhook.ts`) ; statut, code d'erreur et `metadata` ne sont jamais lus — `metadata.paid_customer` contient des données personnelles, à ignorer. Un corps d'une autre forme est ignoré (200), le polling prend le relais.

### Stratégie de capture (décisions d'Amen du 9 déc. 2026)

- **Trois couches, pilotables sans code** :
  - **Capacités** (fait technique, par migration) : pour chaque couple (passerelle, méthode), l'identifiant de la méthode chez la passerelle (ex. FedaPay `mtn_open`, unique par passerelle) et les stratégies possibles (`direct`, `widget`, `redirect`). Une méthode directe peut aussi passer par le widget ; une méthode indirecte ne peut **jamais** passer en direct.
  - **Politique admin** (choix opérationnel) : stratégie retenue et activation, modifiables à chaud par l'admin. Chaque changement est journalisé automatiquement par trigger (qui, quand, avant, après, motif **facultatif**). Toujours bornée par les capacités, **garanti par la base** (clé étrangère vers les stratégies possibles).
  - **Préférence vendeur** (par espace) : table prévue, vide en V1, prise en compte seulement si la politique admin l'autorise ; elle aussi bornée par les capacités.
- **Une seule fonction décide** : `resolveCaptureStrategy(passerelle, méthode, espace)` = préférence vendeur autorisée → politique admin → widget si possible. Aucun nom de pays ou d'opérateur en dur.
- **Stratégie figée** sur chaque transaction à sa création (`transactions.capture_strategy`). Réouverture, polling et webhook lisent la transaction, **jamais** la configuration du moment : une tentative créée en direct reste traitée en direct après un passage de la politique en widget.
- **Désactiver une méthode** dans SioPay bloque la capture directe et la redirection. Le widget n'est pas restreint : il propose ce que la passerelle affiche. Chez une passerelle **sans widget**, une méthode désactivée n'est pas proposée du tout (décision d'Amen du 24 déc.).
- **Capture directe** : la ligne est insérée **avant** la capture ; la capture (2e appel avec le `payment_token`) se fait dans la **même requête** que la création, le token restant en mémoire ; **aucune nouvelle tentative automatique** ; réponse au navigateur `{ awaitingConfirmation: true }` ; une réouverture d'une tentative directe ne capture **jamais** (elle répondrait par une seconde demande sur le téléphone).
- **Paiement avec une autre méthode que celle initiée** (ex. MTN initié, Moov utilisé) : validé dès que l'`external_id` correspond et que le GET authentifié confirme le paiement, montant et devise toujours contrôlés.
- **Résultat de l'appel de capture directe** (décision d'Amen du 9 déc.), classé par une fonction unique, `classifyCaptureError` (`lib/payments/capture-outcome.ts`), réutilisable par toute passerelle :
  - **refus clair** (réponse 4xx exploitable, sauf 408 : numéro invalide, requête rejetée…) → la demande n'est pas partie : l'interface peut proposer **tout de suite** une nouvelle tentative (`capture_rejected`) ;
  - **résultat incertain** (délai dépassé, erreur réseau, 5xx, 408, réponse illisible) → la demande est peut-être partie : réponse « vérifiez votre téléphone » (`{ awaitingConfirmation: true }`), la tentative reste `pending`, **aucune nouvelle capture**, le polling tranche. But : éviter une double demande sur le téléphone et un double paiement.
  - **Aucun délai après un résultat incertain** (décision d'Amen du 9 déc.) : la nouvelle tentative est proposée **immédiatement**, comme après un refus clair ; le serveur ne bloque jamais. Amen préfère le risque d'un double paiement, détecté et signalé, à une vente perdue (il a observé qu'un opérateur n'accepte pas deux demandes en attente sur le même numéro — à vérifier en réel).
- **Téléphone et pays obligatoires en capture directe** (décision d'Amen du 9 déc.) : numéro au format validé et pays présent dans `countries`, vérifiés côté serveur ; sinon refus (`invalid_phone`) **avant toute création chez la passerelle**. Aucun pays déduit de l'indicatif en dur. Le widget n'exige ni téléphone ni pays.
- **Normalisation des numéros côté serveur, avant tout appel à une passerelle** (décision d'Amen du 21 déc.) : `lib/phone.ts`, règles en **données** (migration 0038), jamais en code. Côté pays (`countries`) : indicatif retiré s'il est saisi, longueur attendue, ancien format et préfixe à lui ajouter en arrière-plan (Bénin : 10 chiffres, un ancien numéro à 8 chiffres reçoit `01`). Côté passerelle (`gateways.direct_phone_keeps_national_prefix`) : si une passerelle ne supporte pas le préfixe en collecte directe, on le note pour elle et le préfixe est retiré juste avant la requête (FedaPay : préfixe accepté — hypothèse à confirmer par l'erreur réelle au prochain essai). Un numéro qui ne respecte pas les règles du pays → `invalid_phone`, avant toute création chez la passerelle.
- **Future interface admin de la politique** : renseigner `changed_by` (qui) et `change_reason` (motif facultatif) **dans le même UPDATE** que le changement ; le trigger les recopie dans `gateway_method_policy_changes` puis les remet à null (sans `changed_by`, le journal retient le rôle Postgres). **Jamais d'upsert** sur `gateway_method_policies` : son INSERT spéculatif déclencherait le trigger et journaliserait une fausse « insertion » ; faire un UPDATE, puis un INSERT seulement si aucune ligne n'existe.
- **Méthode rapportée par la passerelle**, sur chaque transaction : texte brut facultatif tel que renvoyé, jamais modifié (`reported_payment_method_raw`) ; correspondance facultative vers notre méthode (`reported_payment_method_id`), résolue via l'identifiant de la table des capacités (même donnée qu'à l'envoi). Affichage : méthode reconnue → notre méthode (logo, stats) ; sinon texte brut ; sinon rien. Cette information ne sert **jamais** à valider un paiement ; un identifiant inconnu → avertissement Sentry (sauf PayDunya : une ligne de journal seulement, décision du 31 déc. ; passerelle, identifiant ou son empreinte s'il n'a pas la forme d'un code, notre id), jamais une erreur. La méthode initiée (`payment_method_id`) reste distincte et inchangée.

- **Règles de capture générales** (décision d'Amen du 19 déc.), selon le parcours de la méthode chez la passerelle :
  - **Direct** : on capture (2e appel), la demande arrive sur le téléphone de l'acheteur.
  - **Checkout** : le 2e appel renvoie un lien, vers lequel on redirige l'acheteur.
  - **OTP** : on s'arrête au 1er lien et on redirige l'acheteur.
  - Checkout et OTP passent par le **widget** quand la passerelle en a un (FedaPay), sinon par **redirection** (PayDunya depuis le 31 déc. ; FeexPay en tranche 2).
  - **Carte bancaire** : toujours en redirection, proposée seulement si le vendeur déclare qu'elle est active sur son compte de passerelle. Pas pour S4/S5.
- **Notre identifiant chez la passerelle** (décision d'Amen du 19 déc.) : il passe par le paramètre dédié de la passerelle (ex. FedaPay `merchant_reference`) ou, à défaut, en custom data. La donnée sûre reste la référence de la passerelle (`external_id`), seule garantie dans le webhook.

- **Méthodes proposées filtrées par le pays de l'acheteur** (décision d'Amen du 21 déc.) : seules les méthodes du pays choisi par l'acheteur sont proposées, d'après nos données (`payment_methods.country_code`), jamais un nom de pays en dur ; « Autre moyen de paiement » reste proposé pour toute passerelle qui a un widget ou une page hébergée (31 déc.) ; **masqué** sinon, ex. FeexPay (décision d'Amen du 24 déc.).

### Décisions de principe

- **Live uniquement** (décision d'Amen du 21 déc.) : SioPay ne construit jamais pour l'environnement sandbox des passerelles. Aucun choix d'environnement nulle part — formulaires, identifiants, widget : l'environnement est toujours live. Des clés reconnaissables comme sandbox (préfixes documentés par FedaPay `pk_sandbox_` / `sk_sandbox_`) sont refusées à l'enregistrement et au chargement.
- **Refus de la passerelle affiché sur la PAGE DE TEST uniquement** (décision d'Amen du 21 déc., restreinte le 29 déc.) : sur une session `is_test` (préversion), **seuls le code HTTP et le code d'erreur** de la passerelle sont renvoyés au navigateur. **Jamais un message libre**, même masqué : aucun masque ne couvre un numéro à 8 chiffres, un numéro avec séparateurs, un nom ou notre id de transaction. Le message n'est d'ailleurs plus conservé nulle part. **Jamais dans le vrai checkout** : côté serveur, seuls le code HTTP, le code d'erreur et les **noms** des champs sont journalisés.

- **PayDunya intègre la V1** (décision d'Amen du 31 déc., voir sa section), après FeexPay : trois passerelles réelles. Historique :
- **2e passerelle : ordre FeexPay → PayDunya → FedaPay + passerelle factice de contrat** (décision d'Amen du 19 déc.). **FeexPay** est prioritaire, à qualifier (API réelle) avant toute ligne de code en S5. PayDunya, écarté le 8 déc. (instabilité, coupure d'API sans préavis, liste blanche d'IP), a levé l'obligation d'IP fixe (réponse de son support) : si FeexPay échoue à la qualification, PayDunya devient le repli, soumis à la **même grille** (dont un vrai appel API depuis Vercel, sans démarche préalable). FedaPay seule + passerelle factice de contrat n'est plus que le **dernier recours**.
- **Abandon = statut de session, jamais de tentative** (décision d'Amen du 19 déc.) : statut marketing plus que technique — le client, après une ou plusieurs tentatives dans une même session, a fini par renoncer à l'achat (`checkout_sessions.status = abandonnee`). Une tentative expire simplement (`expired`, point de vue de la passerelle). Règle exacte de détection à décider avec Amen au début de S7.
- **Stratégie de capture par couple (passerelle, méthode)**, trois stratégies : `direct` (paiement initié par le serveur), `widget` (widget de la passerelle sur une transaction créée côté serveur), `redirect` (page hébergée de la passerelle). Détail des trois couches et de la résolution : « Stratégie de capture » ci-dessus.

### Pistes écartées et pourquoi

- **FeexLink (page de paiement hébergée de FeexPay) : abandonné pour le moment** (décision d'Amen du 24 déc.). Conséquence : « Autre moyen de paiement » reste **masqué** pour FeexPay.
  - **Pourquoi** : un lien ne peut pas expirer dans notre fenêtre de suivi (30 min). `expireIn` est en **jours**, minimum 1 (la documentation annonce des minutes ; confirmé par le support FeexPay le 24 déc. ; prouvé : `expireIn: 25` → `expires_at` 25 jours plus tard) ; ni expiration en minutes, ni désactivation d'un lien par API (« pas encore prévu », support). Un acheteur pourrait donc payer bien après la fin de notre suivi.
  - **Faits prouvés en réel** (24 déc., deux liens payés en MTN Bénin) : création par `POST /api/feexlinks/generate` (`/api/feexlink/api-create` → 404 sur `api-v2.feexpay.me`) ; la référence du lien ne donne **pas** le statut du paiement (404, même payé) ; `callback_info` est accepté à la création mais **ignoré** (`null` sur le paiement) ; `description` est affichée à l'acheteur, y compris dans l'URL ; la page propose le Congo Brazzaville (XAF).
  - **Suivi possible, prouvé** : `GET /api/feexlinks/status/{description}?shop=<id de boutique>` renvoie les paiements du lien (`uses_log` : référence, montant, statut, cause) ; la référence du paiement s'interroge ensuite par le GET de statut habituel.
  - **À réexaminer** si FeexPay ajoute une expiration en minutes ou la désactivation d'un lien par API.

---

## Workflow git

- **Branche principale :** `main`
- **Branche par feature/fix :** `feat/<sujet>` ou `fix/<sujet>`
- Deux agents ne travaillent jamais simultanément sur la même branche
- **Avant un merge :** lint passant (`npm run lint`), build passant (`npm run build`), relecture du diff
- Pas de push direct sur `main` — passer par une branche + merge
- Messages de commit en anglais, au présent impératif : `Add payment webhook handler`

### Règles absolues sur les branches et les commits

1. **Toute tâche de développement commence par une nouvelle branche**, même si l'on se trouve sur `main` au départ. Aucun code ne s'écrit directement sur `main`. `main` est la base stable — elle n'accueille que des merges validés.
2. **Commit et push sont interdits sans autorisation explicite.** Après avoir terminé un développement, s'arrêter et attendre l'instruction. Ne jamais committer ni pousser de sa propre initiative, même pour "sauvegarder" ou "nettoyer".

---

## Process de travail

1. **Lire le PRD** pour toute nouvelle fonctionnalité — vérifier la phrase-test (PRD §14)
2. **Noyau de paiement** : définir le contrat (types, interface de passerelle, états) avant le code ; tester exhaustivement avant de merger
3. **Reste du produit** : itération libre, valider visuellement sur mobile avant de commiter
4. **Taille des tâches** : une branche = une feature cohérente ; pas de PR géantes
5. **Validation** : tester sur petit écran et simuler connexion lente pour tout écran public (checkout en particulier)
6. **S'arrêter** quand le comportement demandé est couvert — ne pas ajouter de configurabilité ou d'abstraction supplémentaire

---

## Ne jamais faire

- Coder en dur un pays, une devise, un opérateur Mobile Money ou un indicatif téléphonique dans la logique métier
- Afficher un montant sans sa devise
- Introduire une détention de fonds, même transitoire
- Modifier les fichiers `components/ui/` autrement qu'avec `npx shadcn add`
- Utiliser `runtime = 'edge'` — rester sur Node.js (Fluid Compute Vercel)
- Consommer les clés API de passerelle d'un vendeur pour autre chose que créer un encaissement et lire son statut (jamais de débit, de transfert sortant ni de remboursement — décision d'Amen du 19 déc.)
- Désactiver RLS sur une table Supabase
- Commiter `.env.sentry-build-plugin` ou tout fichier contenant un secret

---

## Observabilité (Sentry)

- `NEXT_PUBLIC_SENTRY_DSN` n'existait dans **aucun** environnement Vercel avant le 21 déc. à 16 h 17 (seulement dans `.env.local`) : toutes les alertes Sentry du code étaient muettes sur Vercel jusque-là. Ajoutée en **Production + Preview** par Amen, préversion redéployée (variable figée au build).
- **Fait prouvé le 22 déc. à 09:46** : une erreur serveur de la préversion (route `/api/sentry-example-api`) est bien arrivée dans Sentry — les alertes serveur ne sont plus muettes.
- Côté navigateur, les erreurs Sentry sont bloquées par les bloqueurs de publicités (constaté le 22 déc. sur la page d'exemple) : `tunnelRoute` de `@sentry/nextjs` est prévu en S7 pour le checkout.
- **Audit du 22 déc. (aucune donnée sensible en clair)** — jamais, dans un `console.*`, un appel Sentry et ses `extra`, une réponse d'erreur HTTP ou une ligne `webhook_decision` : numéro de téléphone, e-mail, nom, adresse IP, clé, jeton, payload de passerelle, `metadata.paid_customer`.
  - **Écart majeur corrigé** : les trois configurations Sentry passaient `dataCollection: {}`, ce qui fait collecter par Sentry v10 **tout** par défaut (IP, cookies, en-têtes, corps HTTP entrants et sortants — payloads de webhook, corps de capture avec le téléphone et le jeton —, données des requêtes base, variables locales des piles). Désormais `SENTRY_DATA_COLLECTION` (`lib/observability/sentry-data-collection.ts`) coupe tout, pour serveur, edge et navigateur. **Des données personnelles ont pu partir vers Sentry entre le 21 déc. 16 h 17 et le déploiement de ce correctif** (traces échantillonnées à 100 %) : à vérifier et purger dans Sentry par Amen.
  - **Toute erreur envoyée à Sentry passe par `safeError`** (`lib/observability/safe-error.ts`) : nom, message masqué (e-mail, numéro, IP, clé), code d'erreur base — jamais les propriétés de l'erreur (une erreur PostgREST porte `details` = « Failing row contains (…) », c'est-à-dire l'e-mail et le téléphone de la ligne).
  - Le diagnostic de refus de la page de test ne contient plus aucun texte de la passerelle (décision d'Amen du 29 déc.) : code HTTP et code d'erreur seulement (`testDiagnosticOf`).
  - Preuve : `no-sensitive-output.integration.test.ts` — parcours complet (capture refusée puis acceptée, webhook avec `paid_customer`, polling avec un GET en échec, erreur inattendue) : aucune donnée sensible dans la console, Sentry ni les réponses HTTP.

## Statistiques et sessions de test (`is_test`)

- **Inventaire du 22 déc.** : **aucune statistique n'existe encore** — aucune vue, aucune requête d'agrégation, aucun appel `rpc`, aucun `count` hors tests ; `daily_visit_counts` / `visit_dedup` n'ont encore aucun écrivain ; `events` reçoit `payment_succeeded` / `payment_failed` (avec `session_id`) depuis la route webhook, y compris pour les sessions de test.
- **Règle** : `is_test` est porté par `checkout_sessions` (0017) ; une transaction, un événement ou une livraison est « de test » si sa session l'est. **Toute statistique (S12 et après) exclut les sessions `is_test`** en joignant `checkout_sessions` (`is_test = false`) — y compris pour `events` (via `session_id`).
- **Garantie proposée pour S12 (plan seulement, migration non créée)** : une vue `live_transactions` (`security_invoker`, `transactions` jointes à `checkout_sessions` où `is_test = false`) et l'équivalent pour `events`, seules sources autorisées des statistiques, avec un test d'intégration qui insère une session de test et vérifie qu'elle n'apparaît dans aucun chiffre.

## Avant fusion de la PR n° 2

Même liste que dans `PLAN.md` (S4), tenue à jour aux deux endroits.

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

## Questions ouvertes

- **Framework de test** : aucun runner configuré. Avant de travailler sur le noyau de paiement, choisir et installer (Vitest recommandé pour la compatibilité avec l'écosystème Next.js / Vite).
- ~~`tracesSampleRate: 1`~~ — **réglé le 23 déc.** (décision d'Amen) : `sentryTracesSampler` (`lib/observability/sentry-traces.ts`), commun aux trois configurations Sentry : 0,1 pour les pages et les routes (ou la décision de la trace entrante), **0 pour `/api/cron/poll-payments`**, même dans une trace échantillonnée ; les check-ins du moniteur ne sont pas des traces.
- **`sentry-example-page/`** : à supprimer avant le premier écran réel du produit.
- **Import `withSentryConfig` déprécié** : `next.config.ts` importe depuis `@sentry/nextjs` — à migrer vers `@sentry/nextjs/config` avant la v11.
