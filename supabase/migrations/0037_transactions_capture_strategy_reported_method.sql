-- Décisions d'Amen du 9 déc. 2026 :
--
-- capture_strategy : FIGÉE à la création de la tentative. Réouverture,
-- polling et webhook lisent cette colonne, jamais la configuration du moment
-- (une tentative créée en direct reste en direct même si la politique passe
-- en widget). Nullable : lignes antérieures et tentatives hors passerelle.
--
-- Méthode RAPPORTÉE par la passerelle (distincte de payment_method_id, la
-- méthode initiée, qui reste inchangée) :
--   reported_payment_method_raw : texte brut tel que renvoyé, jamais modifié ;
--   reported_payment_method_id : notre méthode, si l'identifiant est connu
--   des capacités (gateway_methods.gateway_method_code).
-- Ne sert JAMAIS à valider un paiement.

alter table transactions
  add column capture_strategy text check (capture_strategy in ('direct', 'widget', 'redirect')),
  add column reported_payment_method_raw text,
  add column reported_payment_method_id uuid references payment_methods(id) on delete restrict;

create index transactions_reported_payment_method_id_idx on transactions (reported_payment_method_id);
