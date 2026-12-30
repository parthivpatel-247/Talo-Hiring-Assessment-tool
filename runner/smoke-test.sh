#!/usr/bin/env bash
# Runs "read two numbers, print their sum" in every language through the HTTPS proxy,
# exactly as Talo calls it. Usage: ./smoke-test.sh  (reads RUNNER_DOMAIN and RUNNER_KEY from .env)
set -uo pipefail
cd "$(dirname "$0")"
set -a; . ./.env; set +a
URL="https://$RUNNER_DOMAIN/api/v2/execute"
run() { # language file code
  body="$(python3 -c 'import json,sys; print(json.dumps({"language":sys.argv[1],"version":"*","files":[{"name":sys.argv[2],"content":sys.argv[3]}],"stdin":"2 3\n","run_timeout":3000,"compile_timeout":10000}))' "$1" "$2" "$3")"
  out="$(curl -sS -m 30 -H "Authorization: Bearer $RUNNER_KEY" -H 'Content-Type: application/json' -d "$body" "$URL" | python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("run") or {}).get("stdout","").strip() or d)')"
  if [ "$out" = "5" ]; then echo "ok   $1"; else echo "FAIL $1: $out"; fi
}
run python main.py 'a,b=map(int,input().split());print(a+b)'
run javascript main.js 'const [a,b]=require("fs").readFileSync(0,"utf8").trim().split(/\s+/).map(Number);console.log(a+b)'
run typescript main.ts 'const [a,b]=require("fs").readFileSync(0,"utf8").trim().split(/\s+/).map(Number);console.log(a+b)'
run c main.c '#include <stdio.h>
int main(){int a,b;scanf("%d %d",&a,&b);printf("%d\n",a+b);}'
run c++ main.cpp '#include <iostream>
int main(){int a,b;std::cin>>a>>b;std::cout<<a+b<<"\n";}'
run java Main.java 'import java.util.*;public class Main{public static void main(String[] x){Scanner s=new Scanner(System.in);System.out.println(s.nextInt()+s.nextInt());}}'
run csharp Main.cs 'using System;class P{static void Main(){var p=Console.ReadLine().Split();Console.WriteLine(int.Parse(p[0])+int.Parse(p[1]));}}'
run go main.go 'package main
import "fmt"
func main(){var a,b int;fmt.Scan(&a,&b);fmt.Println(a+b)}'
run kotlin Main.kt 'fun main(){val (a,b)=readLine()!!.split(" ").map{it.toInt()};println(a+b)}'
run ruby main.rb 'a,b=gets.split.map(&:to_i);puts a+b'
# Without the key: must be refused.
code="$(curl -s -o /dev/null -w '%{http_code}' -m 10 -d '{}' "$URL")"
[ "$code" = "404" ] && echo "ok   no key is refused" || echo "FAIL no key gave $code"
