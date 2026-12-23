-- REMPLACÉE par 0030 : la règle « une seule tentative active par session »
-- était fausse (une session porte plusieurs tentatives).
--
-- Au plus une tentative active (pending / processing) par checkout_session.
--
-- Pourquoi : une tentative fermée sans payer reste pending chez la passerelle,
-- rouvrable et payable (prouvé contre l'API FedaPay live le 8 déc. 2026). En
-- créer une seconde à côté exposerait l'acheteur à payer deux fois le même
-- parcours. La règle applicative (lib/payments/checkout-payment.ts) rouvre
-- la tentative existante ; cet index est le garde-fou qui tient aussi quand
-- deux requêtes simultanées (double clic) arrivent sur deux instances
-- serveur différentes, là où un verrou en mémoire ne voit rien.
--
-- 'expired' n'est pas inclus : c'est notre propre verdict (polling épuisé),
-- pas celui de la passerelle. La décision d'ouvrir une nouvelle tentative
-- après une tentative expirée passe toujours par un GET authentifié.
--
-- Compatible avec le rejeu idempotent de upsertTransaction : un INSERT ...
-- ON CONFLICT (gateway_credential_id, external_id) DO NOTHING qui rejoue la
-- tentative active s'arrête sur l'index d'arbitrage avant d'atteindre
-- celui-ci (prouvé par idempotence.integration.test.ts).
create unique index transactions_one_active_per_session
  on transactions (session_id)
  where payment_status in ('pending', 'processing');
