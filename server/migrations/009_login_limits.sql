-- 每个账号、来源地址、注册来源各保留一个活动窗口。标识仅存带密钥的摘要及脱敏提示。
CREATE TABLE login_limits (
  id           CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  window_id    CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind         ENUM('email','ip','register') NOT NULL,
  label        VARCHAR(120) NOT NULL,
  attempts     INT UNSIGNED NOT NULL DEFAULT 0,
  last_seq     INT UNSIGNED NOT NULL DEFAULT 0,
  updated_at   DATETIME(3) NOT NULL,
  expires_at   DATETIME(3) NOT NULL,
  KEY ix_login_limits_expiry (expires_at),
  UNIQUE KEY uq_login_window (window_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
