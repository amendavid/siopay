-- Donnée de référence : la passerelle FedaPay. Les données de référence
-- (gateways, payment_methods, processors) s'insèrent par migration versionnée,
-- jamais à la main. Sans cette ligne, aucun vendeur ne peut enregistrer ses
-- identifiants FedaPay (gateway_credentials.gateway → gateways.code).
insert into gateways (code, name, is_active) values ('fedapay', 'FedaPay', true) on conflict (code) do nothing;
