-- Runs once, when the postgres volume is first created. The main `megatron` database
-- comes from POSTGRES_DB; tests need their own database alongside it.
CREATE DATABASE megatron_test;
