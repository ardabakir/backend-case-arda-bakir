-- Runs once, when the Postgres volume is first created.
-- The test suite migrates and uses this database (PLAN.md section 7).
CREATE DATABASE app_test;
