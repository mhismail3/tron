// Laws of block security/path-shape: whether a path lies within a root (the root itself or below it).
// Paths enter as their components (the names between `/`) and each name as a token.
// Shell: packages/gateway/src/machine/path-containment.ts (containedWithin).
// The block refines this module. Edit a definition or a law only with a new independent review.
abstract module SecurityPathShapeLaws {
  // Token: the number the shell gives one name of one call. A JavaScript number in the compiled block, which only
  // compares tokens.
  newtype Token = x: int | 0 <= x < 0x1_0000_0000
  // List: a linked list, crossing to the shell as an array.
  datatype List<T> = Nil | Cons(head: T, tail: List<T>)

  // Elems: the items of a linked list, in order.
  ghost function Elems<T>(l: List<T>): seq<T> { if l.Nil? then [] else [l.head] + Elems(l.tail) }

  // Under: the root's components are the path's first components, each compared whole: the path is the root or
  // below it.
  ghost predicate Under(root: seq<Token>, path: seq<Token>) { |root| <= |path| && path[..|root|] == root }

  // Whether the path is the root or below it.
  function Contained(root: List<Token>, path: List<Token>): bool

  // C1 containment: a path is within a root exactly when it is the root itself or below it: the root's components
  // are its first components, each compared whole. A sibling whose name extends the root's last name (/a/bc under
  // /a/b), an ancestor of the root and an unrelated path are refused; a path that named `..` is judged where it
  // points once resolved, so `..` never escapes.
  lemma C1Containment(root: List<Token>, path: List<Token>)
    ensures Contained(root, path) <==> Under(Elems(root), Elems(path))

  // Assumption A1: the shell gives equal names equal tokens and distinct names distinct tokens within one call.
  // Assumption A2: every path is absolute and resolved, given as its non-empty components in order, none `.` or
  // `..`: the shell resolves the root and the candidate as Node's path.relative did, so a candidate that names `..`
  // is judged where it points.
}
