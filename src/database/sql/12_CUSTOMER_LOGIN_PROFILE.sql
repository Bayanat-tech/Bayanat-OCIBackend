-- Run as each Bayanat application owner (also CUSTOMERS for the central login table).
-- Additive and repeatable. Existing users remain INTERNAL; customer identities must be explicitly selected.
SET SERVEROUTPUT ON
DECLARE
  PROCEDURE migrate(t VARCHAR2) IS
    n NUMBER;
    PROCEDURE add_column(col VARCHAR2, definition VARCHAR2) IS
    BEGIN
      SELECT COUNT(*) INTO n FROM USER_TAB_COLUMNS WHERE TABLE_NAME=t AND COLUMN_NAME=col;
      IF n=0 THEN EXECUTE IMMEDIATE 'ALTER TABLE '||t||' ADD ('||col||' '||definition||')'; END IF;
    END;
  BEGIN
    SELECT COUNT(*) INTO n FROM USER_TABLES WHERE TABLE_NAME=t;
    IF n=0 THEN RETURN; END IF;
    add_column('USER_TYPE','VARCHAR2(10 CHAR) DEFAULT ''INTERNAL'' NOT NULL');
    add_column('CUST_CODE','VARCHAR2(20 CHAR)');
    add_column('PRIN_CODE','VARCHAR2(5 CHAR)');
    SELECT COUNT(*) INTO n FROM USER_CONSTRAINTS WHERE CONSTRAINT_NAME=t||'_USER_TYPE_CK';
    IF n=0 THEN EXECUTE IMMEDIATE 'ALTER TABLE '||t||' ADD CONSTRAINT '||t||'_USER_TYPE_CK CHECK (USER_TYPE IN (''INTERNAL'',''CUSTOMER'') AND (USER_TYPE<>''CUSTOMER'' OR (PRIN_CODE IS NOT NULL AND CUST_CODE IS NOT NULL)))'; END IF;
    DBMS_OUTPUT.PUT_LINE(USER||'.'||t||' customer profile ready');
  END;
BEGIN
  migrate('SEC_LOGIN');
  migrate('SEC_LOGINTEST');
END;
/
