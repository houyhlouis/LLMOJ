// Shared by the judge self-test and the native qualification corpus. Both use the input "20 22".
export interface LanguageProgram {
  name: string;
  language: string;
  options: Record<string, string>;
  code: string;
  expected: string;
}

const SUM = "42";

const C_SUM = `#include <stdio.h>
int main(void) { long long a, b; if (scanf("%lld %lld", &a, &b) != 2) return 1; printf("%lld\\n", a + b); return 0; }
`;
const CPP_SUM = `#include <iostream>
int main() { long long a, b; std::cin >> a >> b; std::cout << a + b << std::endl; }
`;

export const languagePrograms: LanguageProgram[] = [
  ...["g++", "clang++"].flatMap(compiler =>
    ["64", "32"].map(m => ({
      name: `C++ (${compiler}, ${m}-bit)`,
      language: "cpp",
      options: { compiler, std: "c++17", O: "2", m },
      code: CPP_SUM
    }))
  ),
  ...["gcc", "clang"].flatMap(compiler =>
    ["64", "32"].map(m => ({
      name: `C (${compiler}, ${m}-bit)`,
      language: "c",
      options: { compiler, std: "c11", O: "2", m },
      code: C_SUM
    }))
  ),
  {
    name: "Java",
    language: "java",
    options: {},
    code: `import java.util.Scanner;
public class Main { public static void main(String[] args) { Scanner in = new Scanner(System.in); System.out.println(in.nextLong() + in.nextLong()); } }
`
  },
  {
    name: "Kotlin",
    language: "kotlin",
    options: { version: "1.9", platform: "jvm" },
    code: `fun main() { val (a, b) = readLine()!!.trim().split(" ").map { it.toLong() }; println(a + b) }
`
  },
  {
    name: "Pascal",
    language: "pascal",
    options: { optimize: "2" },
    code: `var a, b: int64;
begin readln(a, b); writeln(a + b); end.
`
  },
  {
    name: "Python 2.7",
    language: "python",
    options: { version: "2.7" },
    code: `a, b = map(int, raw_input().split())
print a + b
`
  },
  ...["3.9", "3.10"].map(version => ({
    name: `Python ${version}`,
    language: "python",
    options: { version },
    code: `a, b = map(int, input().split())
print(a + b)
`
  })),
  {
    name: "Rust",
    language: "rust",
    options: { version: "2021", optimize: "2" },
    code: `use std::io::Read;
fn main() { let mut s = String::new(); std::io::stdin().read_to_string(&mut s).unwrap(); let v: Vec<i64> = s.split_whitespace().map(|x| x.parse().unwrap()).collect(); println!("{}", v[0] + v[1]); }
`
  },
  {
    name: "Swift",
    language: "swift",
    options: { version: "5", optimize: "O" },
    code: `let v = readLine()!.split(separator: " ").map { Int($0)! }
print(v[0] + v[1])
`
  },
  {
    name: "Go",
    language: "go",
    options: { version: "1.x" },
    code: `package main
import "fmt"
func main() { var a, b int64; fmt.Scan(&a, &b); fmt.Println(a + b) }
`
  },
  {
    name: "Haskell",
    language: "haskell",
    options: { version: "2010" },
    code: `main = do { [a, b] <- fmap (map read . words) getLine; print (a + b :: Integer) }
`
  },
  {
    name: "C#",
    language: "csharp",
    options: { version: "12" },
    code: `using System;
class Program { static void Main() { var p = Console.ReadLine().Split(' '); Console.WriteLine(long.Parse(p[0]) + long.Parse(p[1])); } }
`
  },
  {
    name: "F#",
    language: "fsharp",
    options: {},
    code: `let p = System.Console.ReadLine().Split(' ')
printfn "%d" (int64 p.[0] + int64 p.[1])
`
  }
].map(testCase => ({ ...testCase, expected: SUM }));
