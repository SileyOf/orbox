-- 通行密钥（WebAuthn / Passkey）：一个用户可以有多个（手机、电脑、硬件钥匙）
CREATE TABLE passkeys (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id       BIGINT UNSIGNED NOT NULL,
  credential_id VARCHAR(1364) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  public_key    VARBINARY(1024) NOT NULL,
  counter       BIGINT UNSIGNED NOT NULL DEFAULT 0,
  transports    JSON NULL,
  name          VARCHAR(60) NOT NULL DEFAULT '',
  backed_up     TINYINT(1) NOT NULL DEFAULT 0,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at  DATETIME NULL,
  UNIQUE KEY uq_passkeys_credential (credential_id),
  KEY ix_passkeys_user (user_id),
  CONSTRAINT fk_passkeys_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
