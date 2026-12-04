-- One application owner, shared by migrate, api, worker and seed.
-- Run during initialisation as postgres: psql -v app_password=... -f roles.sql
\set ON_ERROR_STOP on
CREATE ROLE gitaudience LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'app_password';
CREATE DATABASE gitaudience OWNER gitaudience;
ALTER ROLE postgres PASSWORD NULL;
