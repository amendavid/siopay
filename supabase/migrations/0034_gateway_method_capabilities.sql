-- Capacités (fait technique) par couple (passerelle, méthode) — décision
-- d'Amen du 9 déc. 2026. Insérées par migration uniquement.
--
-- gateway_methods : l'identifiant de la méthode chez la passerelle (FedaPay :
-- le « mode », ex. mtn_open). Unique par passerelle : c'est la même donnée qui
-- sert à l'envoi (capture directe) et à reconnaître la méthode rapportée par
-- la passerelle (transactions.reported_payment_method_id).
--
-- gateway_method_strategies : les stratégies possibles, une ligne par
-- stratégie. La politique admin et la préférence vendeur y pointent par clé
-- étrangère composite : une stratégie non possible (ex. direct pour une
-- méthode indirecte) est refusée par la base elle-même, pas seulement par le
-- code. Une méthode directe a aussi la ligne widget ; une méthode indirecte
-- n'a jamais la ligne direct.

create table gateway_methods (
  id uuid primary key default gen_random_uuid(),
  gateway_code text not null references gateways(code) on delete restrict,
  payment_method_id uuid not null references payment_methods(id) on delete restrict,
  gateway_method_code text not null check (gateway_method_code <> ''),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (gateway_code, payment_method_id),
  unique (gateway_code, gateway_method_code)
);

create index gateway_methods_payment_method_id_idx on gateway_methods (payment_method_id);

create trigger gateway_methods_set_updated_at
  before update on gateway_methods
  for each row
  execute function set_updated_at();

-- cascade depuis gateway_methods : une stratégie possible n'a aucun sens
-- sans sa capacité. La politique et les préférences, elles, la référencent
-- en restrict : retirer une stratégie encore utilisée échoue.
create table gateway_method_strategies (
  id uuid primary key default gen_random_uuid(),
  gateway_code text not null,
  payment_method_id uuid not null,
  strategy text not null check (strategy in ('direct', 'widget', 'redirect')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (gateway_code, payment_method_id, strategy),
  foreign key (gateway_code, payment_method_id)
    references gateway_methods (gateway_code, payment_method_id) on delete cascade
);

create trigger gateway_method_strategies_set_updated_at
  before update on gateway_method_strategies
  for each row
  execute function set_updated_at();

-- Accès service role uniquement : RLS sans aucune policy, privilèges
-- anon/authenticated retirés (défense en profondeur, cf. 0025).
alter table gateway_methods enable row level security;
alter table gateway_method_strategies enable row level security;
revoke all on gateway_methods, gateway_method_strategies from anon, authenticated;
grant select, insert, update, delete on gateway_methods, gateway_method_strategies to service_role;

-- FedaPay : les 7 méthodes à capture directe (modes de la doc « send payment »).
-- sbin = Celtiis Bénin, free_sn = Yas Sénégal (ex-Free), togocel = TMoney Togo :
-- identifiants de la documentation, à confirmer par une transaction réelle.
insert into gateway_methods (gateway_code, payment_method_id, gateway_method_code)
select 'fedapay', pm.id, v.code
from (values
  ('MTN Mobile Money Bénin', 'mtn_open'),
  ('Moov Money Bénin', 'moov'),
  ('Celtiis Cash Bénin', 'sbin'),
  ('Yas Sénégal', 'free_sn'),
  ('MTN Mobile Money Côte d''Ivoire', 'mtn_ci'),
  ('TMoney Togo', 'togocel'),
  ('Moov Money Togo', 'moov_tg')
) as v(name, code)
join payment_methods pm on pm.name = v.name
on conflict (gateway_code, payment_method_id) do nothing;

insert into gateway_method_strategies (gateway_code, payment_method_id, strategy)
select gm.gateway_code, gm.payment_method_id, s.strategy
from gateway_methods gm
cross join (values ('direct'), ('widget')) as s(strategy)
where gm.gateway_code = 'fedapay'
on conflict (gateway_code, payment_method_id, strategy) do nothing;
