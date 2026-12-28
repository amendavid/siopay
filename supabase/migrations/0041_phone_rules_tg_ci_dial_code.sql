-- Règles de numéro du Togo et de la Côte d'Ivoire (même modèle que 0038 ; le
-- Sénégal viendra avec la redirection de méthode, tranche 2 de S5), et option par passerelle : numéro attendu avec l'indicatif du pays.
--
-- Effet sur FedaPay, assumé : un numéro de ces deux pays est désormais
-- normalisé (indicatif retiré, longueur vérifiée) avant l'appel, comme au
-- Bénin ; jusqu'ici il partait tel que saisi.

alter table gateways
  add column direct_phone_includes_dial_code boolean not null default false;

-- Togo : 8 chiffres.
update countries set phone_dial_code = '228', phone_number_length = 8 where code = 'TG';

-- Côte d'Ivoire : 10 chiffres depuis le 31 janv. 2021. L'ancien format à 8
-- chiffres n'a pas de règle : son préfixe dépendait de l'opérateur, il ne se
-- devine pas (numéro refusé, l'acheteur saisit le numéro complet).
update countries set phone_dial_code = '225', phone_number_length = 10 where code = 'CI';
