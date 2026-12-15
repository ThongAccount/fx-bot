output=$(npm test 2>&1)

if printf '%s\n' "$output" | grep -q "failing tests"; then
  printf '%s\n' "$output" | grep -A100 "failing tests"
else
  printf '%s\n' "$output" | tail -8
fi
