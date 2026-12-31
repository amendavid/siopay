-- Méthode 2 d'initiation (décisions d'Amen du 24 déc. 2026). Additive :
-- l'ancien code continue de fonctionner sans elle (il n'écrit que des
-- tentatives de méthode 1, valeur par défaut, toujours avec leur référence).
--
-- gateway_strategies : ce que la passerelle ELLE-MÊME sait faire, une ligne
-- par stratégie, avec son mode d'initiation. L'absence de ligne `widget`
-- signifie « pas de widget » : « Autre moyen de paiement » est alors masqué, et
-- refusé côté serveur.
--   create_then_capture (méthode 1) : création chez la passerelle, puis
--     capture. La ligne transactions est écrite avec la référence.
--   single_call (méthode 2) : un seul appel, qui fait sonner le téléphone. La
--     ligne est écrite AVANT l'appel, sans référence.
--
-- cascade depuis gateways : ces lignes n'ont aucun sens sans leur passerelle
-- et ne portent aucun historique financier.
create table gateway_strategies (
  id uuid primary key default gen_random_uuid(),
  gateway_code text not null references gateways(code) on delete cascade,
  strategy text not null check (strategy in ('direct', 'widget', 'redirect')),
  initiation_mode text not null check (initiation_mode in ('create_then_capture', 'single_call')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (gateway_code, strategy),
  -- Un widget s'ouvre sur une transaction déjà créée chez la passerelle.
  check (strategy <> 'widget' or initiation_mode = 'create_then_capture')
);

create trigger gateway_strategies_set_updated_at
  before update on gateway_strategies
  for each row
  execute function set_updated_at();

-- Accès service role uniquement, comme les autres capacités (0034).
alter table gateway_strategies enable row level security;
revoke all on gateway_strategies from anon, authenticated;
grant select, insert, update, delete on gateway_strategies to service_role;

-- FedaPay : direct et widget, en méthode 1 (comportement inchangé). Toute
-- autre stratégie déjà inscrite (0034) est reprise telle quelle.
insert into gateway_strategies (gateway_code, strategy, initiation_mode)
select 'fedapay', s.strategy, 'create_then_capture'
from (values ('direct'), ('widget')) as s(strategy)
union
select gms.gateway_code, gms.strategy, 'create_then_capture'
from gateway_method_strategies gms
on conflict (gateway_code, strategy) do nothing;

-- Garanti par la base : une méthode ne peut pas avoir une stratégie que sa
-- passerelle n'a pas (ex. widget chez une passerelle sans widget).
alter table gateway_method_strategies
  add constraint gateway_method_strategies_gateway_strategy_fkey
  foreign key (gateway_code, strategy)
  references gateway_strategies (gateway_code, strategy) on delete restrict;

-- Mode FIGÉ à la création de la tentative, comme capture_strategy (0037).
alter table transactions
  add column initiation_mode text not null default 'create_then_capture'
    check (initiation_mode in ('create_then_capture', 'single_call'));

-- Référence de la passerelle absente : seulement en méthode 2, le temps de
-- l'obtenir, avec une clé de passerelle connue (sinon rien ne permet de la
-- rechercher), et jamais sur un paiement réussi. Jamais une chaîne vide.
alter table transactions alter column external_id drop not null;

alter table transactions
  add constraint transactions_external_id_required check (
    (external_id is not null and btrim(external_id) <> '')
    or (
      external_id is null
      and initiation_mode = 'single_call'
      and gateway_credential_id is not null
      and payment_status <> 'succeeded'
    )
  );
