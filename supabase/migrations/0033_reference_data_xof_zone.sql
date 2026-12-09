-- Référentiels de la zone XOF, insérés par migration versionnée (décision
-- d'Amen du 9 déc. 2026 : jamais à la main). Idempotent : XOF existait déjà
-- en base (inséré à la main avant cette règle), il est désormais versionné.
--
-- Méthodes : celles que la documentation FedaPay liste pour ces pays. Les 7
-- premières sont capables de capture directe (capacités : migration 0034) ;
-- les suivantes ne passent que par le widget, et leur identifiant chez
-- FedaPay n'est pas documenté — aucune capacité tant qu'il n'est pas observé.
-- « Yas Sénégal » est l'ancien Free Sénégal ; « TMoney » est le service de
-- l'opérateur Togocom.

insert into currencies (code, name) values ('XOF', 'Franc CFA (BCEAO)')
on conflict (code) do nothing;

insert into countries (code, name, currency_code) values
  ('BJ', 'Bénin', 'XOF'),
  ('SN', 'Sénégal', 'XOF'),
  ('CI', 'Côte d''Ivoire', 'XOF'),
  ('TG', 'Togo', 'XOF')
on conflict (code) do nothing;

insert into processors (code, name) values
  ('mtn', 'MTN'),
  ('moov', 'Moov Africa'),
  ('celtiis', 'Celtiis'),
  ('yas', 'Yas'),
  ('togocom', 'Togocom'),
  ('wave', 'Wave'),
  ('orange', 'Orange'),
  ('bmo', 'BMO'),
  ('coris', 'Coris Money')
on conflict (code) do nothing;

insert into payment_methods (name, processor_code, country_code) values
  -- capture directe possible
  ('MTN Mobile Money Bénin', 'mtn', 'BJ'),
  ('Moov Money Bénin', 'moov', 'BJ'),
  ('Celtiis Cash Bénin', 'celtiis', 'BJ'),
  ('Yas Sénégal', 'yas', 'SN'),
  ('MTN Mobile Money Côte d''Ivoire', 'mtn', 'CI'),
  ('TMoney Togo', 'togocom', 'TG'),
  ('Moov Money Togo', 'moov', 'TG'),
  -- widget seulement
  ('BMO Bénin', 'bmo', 'BJ'),
  ('Coris Money Bénin', 'coris', 'BJ'),
  ('Wave Sénégal', 'wave', 'SN'),
  ('Orange Money Sénégal', 'orange', 'SN'),
  ('Moov Money Côte d''Ivoire', 'moov', 'CI'),
  ('Wave Côte d''Ivoire', 'wave', 'CI'),
  ('Orange Money Côte d''Ivoire', 'orange', 'CI'),
  ('Carte bancaire Visa / MasterCard', null, null)
on conflict (name) do nothing;
