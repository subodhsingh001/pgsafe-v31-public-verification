DO $$
BEGIN
  IF (SELECT count(DISTINCT email) FROM customers) <> 100 THEN
    RAISE EXCEPTION 'Expected all synthetic email identifiers after rollback';
  END IF;
END
$$;
