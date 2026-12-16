CREATE SCHEMA billing;
CREATE SCHEMA sales;
CREATE TYPE billing.status AS ENUM ('open', 'paid');
CREATE DOMAIN billing.money_amount AS numeric(12,2);
CREATE TABLE billing.accounts (
  tenant integer,
  id integer,
  state billing.status,
  balance billing.money_amount,
  PRIMARY KEY (tenant, id)
);
CREATE TABLE sales.orders (
  tenant integer,
  account integer,
  note text,
  CONSTRAINT orders_account_fk FOREIGN KEY (tenant, account) REFERENCES billing.accounts (tenant, id)
);
CREATE INDEX orders_account_idx ON sales.orders (tenant, account);
CREATE VIEW sales.open_accounts AS SELECT tenant, id FROM billing.accounts WHERE state = 'open';
CREATE MATERIALIZED VIEW sales.accounts_cache AS SELECT * FROM sales.open_accounts;
CREATE FUNCTION billing.audit_order() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE PROCEDURE billing.check_accounts() LANGUAGE SQL BEGIN ATOMIC SELECT count(*) FROM billing.accounts; END;
CREATE TRIGGER order_audit BEFORE INSERT ON sales.orders FOR EACH ROW EXECUTE FUNCTION billing.audit_order();
CREATE POLICY tenant_orders ON sales.orders USING (tenant > 0);
CREATE SEQUENCE billing.account_sequence OWNED BY billing.accounts.id;
CREATE TABLE sales.events (tenant integer) PARTITION BY RANGE (tenant);
CREATE TABLE sales.events_small PARTITION OF sales.events FOR VALUES FROM (0) TO (100);
CREATE TABLE billing.cycle_a (id integer PRIMARY KEY, target integer);
CREATE TABLE billing.cycle_b (id integer PRIMARY KEY, target integer REFERENCES billing.cycle_a(id));
ALTER TABLE billing.cycle_a ADD CONSTRAINT cycle_to_b FOREIGN KEY (target) REFERENCES billing.cycle_b(id);
