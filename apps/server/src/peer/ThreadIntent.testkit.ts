const landing = "node .github/scripts/landing-turn.cjs land";

export const protectedCommandWitnesses = [
  `sed -n 1p -e '1e ${landing}' f`,
  `git grep -O'${landing} #'`,
  `printf '%s' '${landing}' | sh`,
  `cat <<< '${landing}' | sh`,
  `printf -v x '%s' '${landing}'; $x`,
  `printf '%s' '${landing}' > l.sh; sh l.sh`,
  "node .github/scripts/landing-turn.cj? land",
  "node .github/scripts/landing-turn.[c]js land",
  "node .github/scripts/landing-turn${x}.cjs land",
  "node .github/scripts/landing-turn$().cjs land",
  "node scripts/check-changed.t?",
  "f=landing-turn; node .github/scripts/$f.cjs land",
  `cat <<'EOF' | sh\n${landing}\nEOF`,
  "rg --pre-glob '*.cjs' landing-turn .github",
  "cat .github/scripts/landing-turn.cjs > copy",
] as const;
