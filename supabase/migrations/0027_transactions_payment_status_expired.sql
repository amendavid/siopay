-- Aligne transactions.payment_status sur TransactionStatus
-- (lib/payments/types.ts) et sur la machine à états de S3.
--
-- 0018 a livré ('pending','processing','succeeded','failed','abandoned','refunded') :
--   - 'expired' manquait : toute transaction sans réponse définitive (polling
--     épuisé) était refusée par la base — prouvé par
--     lib/payments/__tests__/payment-status-expired.integration.test.ts.
--   - 'abandoned' n'est pas un statut de tentative : l'abandon vit sur
--     checkout_sessions.status ('abandonnee').
--   - 'refunded' : aucun remboursement en V1 (PRD §4).
--
-- Pas de "if exists" : nom confirmé contre la base distante
-- ("violates check constraint transactions_payment_status_check"). Si une
-- ligne porte 'abandoned' ou 'refunded', l'ajout de la contrainte échoue —
-- volontairement, plutôt que de réécrire un historique financier en silence.
alter table transactions drop constraint transactions_payment_status_check;

alter table transactions add constraint transactions_payment_status_check
  check (payment_status in ('pending', 'processing', 'succeeded', 'failed', 'expired'));
