#!/bin/sh
# Lists the OneCLI agents as {"data":[{"name","identifier","id"}]}; `identifier` is the agent group id.
# Use this instead of `onecli agents list`, which also prints every agent's gateway token. Fields are
# picked by name, so one that OneCLI adds later stays out too.
onecli agents list --max 0 |
  jq -e '{data: [(if type == "array" then . else .data end)[] | {name, identifier, id}]}'
