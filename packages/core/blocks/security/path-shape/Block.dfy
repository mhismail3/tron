// Block security/path-shape: definitions and proofs of laws/security/PathShape.dfy.
include "../../../laws/security/PathShape.dfy"

module SecurityPathShape refines SecurityPathShapeLaws {
  // ---------- definitions (compiled to JS) ----------
  // The walk is tail-recursive, so it compiles to a loop and a path of any length is safe.

  function Contained(root: List<Token>, path: List<Token>): bool {
    if root.Nil? then true
    else if path.Nil? || root.head != path.head then false
    else Contained(root.tail, path.tail)
  }

  // ---------- proofs ----------

  // The items of a non-empty list: its head, then the items of its tail.
  lemma ElemsCons<T>(l: List<T>)
    requires l.Cons?
    ensures |Elems(l)| == 1 + |Elems(l.tail)| && Elems(l)[0] == l.head && Elems(l)[1..] == Elems(l.tail)
  {}

  // Contained compares the root's components with the path's first components, each whole.
  lemma ContainedSpec(root: List<Token>, path: List<Token>)
    ensures Contained(root, path) <==> Under(Elems(root), Elems(path))
    decreases root
  {
    if root.Cons? {
      ElemsCons(root);
      if path.Cons? {
        ElemsCons(path);
        ContainedSpec(root.tail, path.tail);
        var r, p := Elems(root), Elems(path);
        if Under(r, p) { assert p[0] == r[0]; assert p[1..][..|r| - 1] == r[1..]; }
        if root.head == path.head && Under(r[1..], p[1..]) { assert p[..|r|] == [p[0]] + p[1..][..|r| - 1]; }
      }
    }
  }

  lemma C1Containment(root: List<Token>, path: List<Token>)
  { ContainedSpec(root, path); }
}
