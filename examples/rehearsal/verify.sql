DO $$
BEGIN
  IF (SELECT count(*) FROM customers) <> 100 OR
     (SELECT count(*) FROM customers WHERE note IS NULL) <> 100 THEN
    RAISE EXCEPTION 'Unexpected fixture state after migration';
  END IF;
END
$$;
