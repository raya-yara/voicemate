# For the acceptance workflow. must_not <what> <command>: fails the step if the command succeeds.
must_not() {
  if bash -c "set -o pipefail; $2"; then
    echo "FAIL  there is $1"
    exit 1
  fi
  echo "PASS  there is no $1"
}
